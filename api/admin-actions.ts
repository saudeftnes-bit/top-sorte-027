import {
    VercelRequest,
    VercelResponse,
    setCorsHeaders,
    getSupabaseServerClient,
    getEfiClient,
    verifyAdminAuth,
    cancelEfiChargeSafely,
    confirmPaymentAtomic,
    verifyAndReleasePixTxid,
} from './_lib/efi-core.js';
import { normalizeRaffleNumbers, isValidRaffleNumber } from '../lib/number-format.js';

/**
 * Cancela cobranças ATIVA de uma rifa na Efí antes de resetar ou excluir a rifa inteira.
 */
async function cancelActiveRaffleCharges(supabase: ReturnType<typeof getSupabaseServerClient>, raffleId: string) {
    const { data: activeTxs } = await supabase
        .from('efi_transactions')
        .select('txid')
        .eq('raffle_id', raffleId)
        .eq('status', 'ATIVA');

    if (!activeTxs || activeTxs.length === 0) return;
    const efipay = getEfiClient();
    for (const tx of activeTxs) {
        if (tx.txid) {
            await cancelEfiChargeSafely(efipay, tx.txid, 1);
        }
    }
}

/**
 * POST /api/admin-actions
 * Gateway autenticado (HMAC token de /api/admin-login) para todas as operações de escrita do painel Admin.
 * Executa com SUPABASE_SERVICE_ROLE_KEY no servidor, mantendo RLS estrito no banco.
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
    setCorsHeaders(res, 'POST,OPTIONS');

    if (req.method === 'OPTIONS') return res.status(200).end();
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    if (!verifyAdminAuth(req)) {
        return res.status(401).json({ error: 'Sessão administrativa inválida ou expirada. Faça login novamente.' });
    }

    try {
        const supabase = getSupabaseServerClient(true);
        const { action, payload } = req.body || {};

        switch (action) {
            case 'createRaffle': {
                const raffle = payload?.raffle;
                if (!raffle || !raffle.title) {
                    return res.status(400).json({ error: 'Dados do sorteio inválidos.' });
                }

                let nextCode = '0001';
                const { data: setting } = await supabase
                    .from('system_settings')
                    .select('value')
                    .eq('key', 'last_edition_number')
                    .maybeSingle();

                let lastCodeInt = 0;
                if (setting?.value) {
                    lastCodeInt = parseInt(setting.value, 10) || 0;
                } else {
                    const { data: lastRaffle } = await supabase
                        .from('raffles')
                        .select('code')
                        .order('code', { ascending: false })
                        .limit(1)
                        .maybeSingle();
                    if (lastRaffle?.code) {
                        lastCodeInt = parseInt(lastRaffle.code, 10) || 0;
                    }
                }
                nextCode = (lastCodeInt + 1).toString().padStart(4, '0');

                await supabase
                    .from('system_settings')
                    .upsert({
                        key: 'last_edition_number',
                        value: nextCode,
                        updated_at: new Date().toISOString(),
                    });

                if (raffle.status === 'active') {
                    const { count } = await supabase
                        .from('raffles')
                        .select('*', { count: 'exact', head: true })
                        .eq('status', 'active');

                    if (count && count > 0) {
                        return res.status(409).json({ error: 'Já existe uma rifa ativa em andamento.' });
                    }
                }

                const { data, error } = await supabase
                    .from('raffles')
                    .insert([{ ...raffle, code: nextCode }])
                    .select()
                    .single();

                if (error) return res.status(500).json({ error: error.message });
                return res.status(200).json({ success: true, data });
            }

            case 'updateRaffle': {
                const { id, updates } = payload || {};
                if (!id || !updates) return res.status(400).json({ error: 'Parâmetros inválidos.' });

                const { data, error } = await supabase
                    .from('raffles')
                    .update({ ...updates, updated_at: new Date().toISOString() })
                    .eq('id', id)
                    .select();

                if (error) return res.status(500).json({ error: error.message });
                return res.status(200).json({ success: true, data });
            }

            case 'deleteRaffle': {
                const { id } = payload || {};
                if (!id) return res.status(400).json({ error: 'ID inválido.' });

                await cancelActiveRaffleCharges(supabase, id);

                const { error } = await supabase.rpc('admin_delete_raffle', { p_raffle_id: id });
                if (error) return res.status(500).json({ error: error.message });
                return res.status(200).json({ success: true });
            }

            case 'resetRaffleNumbers': {
                const { raffleId } = payload || {};
                if (!raffleId) return res.status(400).json({ error: 'raffleId obrigatório.' });

                await cancelActiveRaffleCharges(supabase, raffleId);

                const { data, error } = await supabase.rpc('admin_reset_raffle', { p_raffle_id: raffleId });
                if (error) return res.status(500).json({ error: error.message });
                return res.status(200).json({ success: true, deletedCount: Number(data ?? 0) });
            }

            case 'updateReservationStatus': {
                const { id, status } = payload || {};
                if (!id || !status) return res.status(400).json({ error: 'Parâmetros inválidos.' });

                const { data: resData, error: fetchErr } = await supabase
                    .from('reservations')
                    .select('id, raffle_id, status, efi_txid, payment_amount')
                    .eq('id', id)
                    .maybeSingle();

                if (fetchErr) return res.status(500).json({ error: fetchErr.message });
                if (!resData) return res.status(404).json({ error: 'Reserva não encontrada.' });

                if (resData.status === 'paid') {
                    return res.status(409).json({
                        error: 'Cotas já pagas são protegidas e não podem ter o status alterado.',
                    });
                }

                // Cancelamento de reserva com PIX vinculado exige verificação/remoção na Efí
                if (status === 'cancelled' && resData.efi_txid) {
                    const efipay = getEfiClient();
                    const relRes = await verifyAndReleasePixTxid(supabase, efipay, resData.efi_txid, {
                        allowUnexpired: true,
                    });
                    if (relRes.outcome === 'paid') {
                        return res.status(409).json({
                            error: 'Este PIX já havia sido pago na Efí e foi confirmado automaticamente na grade.',
                        });
                    }
                    if (relRes.outcome !== 'released') {
                        return res.status(502).json({
                            error: relRes.error || 'Não foi possível cancelar a cobrança na Efí.',
                        });
                    }
                    return res.status(200).json({ success: true });
                }

                const updates: any = { status, updated_at: new Date().toISOString() };
                if (status === 'paid') {
                    // Se tinha PIX pendente na Efí, checar antes se já pagou ou cancelar o QR na Efí
                    if (resData.efi_txid) {
                        const efipay = getEfiClient();
                        const detail = await efipay.pixDetailCharge({ txid: resData.efi_txid });
                        if (detail?.status === 'CONCLUIDA') {
                            const confRes = await confirmPaymentAtomic(supabase, resData.efi_txid, detail.pix?.[0]?.horario || null);
                            if (confRes.failed) return res.status(500).json({ error: confRes.errorMessage });
                            return res.status(200).json({ success: true });
                        }
                        if (detail?.status === 'ATIVA') {
                            await cancelEfiChargeSafely(efipay, resData.efi_txid);
                            const recheck = await efipay.pixDetailCharge({ txid: resData.efi_txid });
                            if (recheck?.status === 'CONCLUIDA') {
                                const confRes = await confirmPaymentAtomic(supabase, resData.efi_txid, recheck.pix?.[0]?.horario || null);
                                if (confRes.failed) return res.status(500).json({ error: confRes.errorMessage });
                                return res.status(200).json({ success: true });
                            }
                            await supabase
                                .from('efi_transactions')
                                .update({ status: recheck?.status || 'REMOVIDA_PELO_USUARIO_RECEBEDOR', updated_at: new Date().toISOString() })
                                .eq('txid', resData.efi_txid)
                                .neq('status', 'CONCLUIDA');
                        }
                    }

                    const { data: confirmRes, error: confirmErr } = await supabase.rpc('admin_confirm_manual_payment', {
                        p_id: id,
                        p_amount: null,
                    });
                    if (confirmErr) return res.status(500).json({ error: confirmErr.message });
                    if (!confirmRes?.success) return res.status(404).json({ error: confirmRes?.message || 'Reserva não encontrada.' });
                    return res.status(200).json({ success: true });
                }

                const { error } = await supabase
                    .from('reservations')
                    .update({ status, updated_at: new Date().toISOString() })
                    .eq('id', id);
                if (error) return res.status(500).json({ error: error.message });
                return res.status(200).json({ success: true });
            }

            case 'confirmManualPayment': {
                const { id, amount } = payload || {};
                if (!id) return res.status(400).json({ error: 'ID obrigatório.' });

                const { data: resData, error: fetchErr } = await supabase
                    .from('reservations')
                    .select('id, status, efi_txid')
                    .eq('id', id)
                    .maybeSingle();

                if (fetchErr) return res.status(500).json({ error: fetchErr.message });
                if (!resData) return res.status(404).json({ error: 'Reserva não encontrada.' });
                if (resData.status === 'paid') return res.status(200).json({ success: true });

                if (resData.efi_txid) {
                    const efipay = getEfiClient();
                    const detail = await efipay.pixDetailCharge({ txid: resData.efi_txid });
                    if (detail?.status === 'CONCLUIDA') {
                        const confRes = await confirmPaymentAtomic(supabase, resData.efi_txid, detail.pix?.[0]?.horario || null);
                        if (confRes.failed) return res.status(500).json({ error: confRes.errorMessage });
                        return res.status(200).json({ success: true });
                    }
                    if (detail?.status === 'ATIVA') {
                        await cancelEfiChargeSafely(efipay, resData.efi_txid);
                    }
                }

                const { data: confirmRes, error: confirmErr } = await supabase.rpc('admin_confirm_manual_payment', {
                    p_id: id,
                    p_amount: amount ?? null,
                });

                if (confirmErr) return res.status(500).json({ error: confirmErr.message });
                if (!confirmRes?.success) return res.status(404).json({ error: confirmRes?.message || 'Reserva não encontrada.' });
                return res.status(200).json({ success: true });
            }

            case 'reactivateReservation': {
                const { id, timeoutMinutes = 5 } = payload || {};
                if (!id) return res.status(400).json({ error: 'ID obrigatório.' });

                const { data: resData, error: fetchErr } = await supabase
                    .from('reservations')
                    .select('id, status, efi_txid')
                    .eq('id', id)
                    .maybeSingle();

                if (fetchErr) return res.status(500).json({ error: fetchErr.message });
                if (!resData) return res.status(404).json({ error: 'Reserva não encontrada.' });
                if (resData.status === 'paid' || resData.efi_txid) {
                    return res.status(409).json({ error: 'Reservas pagas ou com PIX vinculado não podem ser reativadas manualmente.' });
                }

                const newExpiresAt = new Date(Date.now() + Number(timeoutMinutes) * 60 * 1000).toISOString();
                const { error } = await supabase
                    .from('reservations')
                    .update({
                        status: 'pending',
                        expires_at: newExpiresAt,
                        updated_at: new Date().toISOString(),
                    })
                    .eq('id', id)
                    .neq('status', 'paid');

                if (error) return res.status(500).json({ error: error.message });
                return res.status(200).json({ success: true });
            }

            case 'deleteReservations': {
                const { ids } = payload || {};
                if (!Array.isArray(ids) || ids.length === 0) {
                    return res.status(200).json({ success: true, deletedCount: 0 });
                }

                const { data: targetRows, error: fetchErr } = await supabase
                    .from('reservations')
                    .select('id, number, status, efi_txid')
                    .in('id', ids);

                if (fetchErr) return res.status(500).json({ error: fetchErr.message });

                const paidRows = (targetRows || []).filter((r: any) => r.status === 'paid');
                if (paidRows.length > 0) {
                    const paidNums = paidRows.map((r: any) => r.number).join(', ');
                    return res.status(409).json({
                        error: `Números já pagos não podem ser excluídos ou liberados: ${paidNums}`,
                    });
                }

                // Se houver reservas pending com efi_txid, verificar/cancelar na Efí antes de excluir
                const txidsToVerify = Array.from(
                    new Set(
                        (targetRows || [])
                            .filter((r: any) => r.status === 'pending' && r.efi_txid)
                            .map((r: any) => String(r.efi_txid))
                    )
                );

                let deletedCount = 0;
                if (txidsToVerify.length > 0) {
                    const efipay = getEfiClient();
                    for (const txid of txidsToVerify) {
                        const relRes = await verifyAndReleasePixTxid(supabase, efipay, txid, {
                            allowUnexpired: true,
                            deleteRow: true,
                        });
                        if (relRes.outcome === 'paid') {
                            return res.status(409).json({
                                error: 'Um ou mais números já haviam sido pagos na Efí e foram confirmados na grade.',
                            });
                        }
                        if (relRes.outcome !== 'released') {
                            return res.status(502).json({
                                error: relRes.error || 'Falha ao cancelar cobrança PIX na Efí antes da exclusão.',
                            });
                        }
                        deletedCount += relRes.releasedCount || 0;
                    }
                }

                // Excluir eventuais reservas sem PIX ou já canceladas
                const remainingIds = (targetRows || [])
                    .filter((r: any) => !(r.status === 'pending' && r.efi_txid))
                    .map((r: any) => r.id);

                if (remainingIds.length > 0) {
                    const { data, error } = await supabase
                        .from('reservations')
                        .delete()
                        .in('id', remainingIds)
                        .neq('status', 'paid')
                        .select('id');

                    if (error) return res.status(500).json({ error: error.message });
                    deletedCount += data?.length || 0;
                }

                return res.status(200).json({ success: true, deletedCount });
            }

            case 'createManualReservation': {
                const { raffleId, buyerName, buyerPhone, numbers, status = 'paid', buyerEmail, paymentAmount = 0 } = payload || {};
                if (!raffleId || !buyerName || !Array.isArray(numbers) || numbers.length === 0) {
                    return res.status(400).json({ error: 'Dados da reserva manual inválidos.' });
                }

                const { data: raffleInfo, error: raffleErr } = await supabase
                    .from('raffles')
                    .select('total_numbers')
                    .eq('id', raffleId)
                    .maybeSingle();

                if (raffleErr || !raffleInfo) {
                    return res.status(404).json({ error: 'Rifa não encontrada.' });
                }

                const normalizedNumbers = normalizeRaffleNumbers(numbers, raffleInfo.total_numbers);
                if (
                    normalizedNumbers.length === 0 ||
                    normalizedNumbers.some(n => !isValidRaffleNumber(n, raffleInfo.total_numbers))
                ) {
                    return res.status(400).json({ error: 'Um ou mais números informados são inválidos para a grade desta rifa.' });
                }

                const { data: manualRes, error: rpcErr } = await supabase.rpc('create_manual_reservation_atomic', {
                    p_raffle_id: raffleId,
                    p_buyer_name: buyerName,
                    p_buyer_phone: buyerPhone || '',
                    p_buyer_email: buyerEmail || '',
                    p_numbers: normalizedNumbers,
                    p_status: status === 'pending' ? 'pending' : 'paid',
                    p_payment_amount: Number(paymentAmount) || 0,
                });

                if (rpcErr) return res.status(500).json({ error: rpcErr.message });
                if (!manualRes?.success) {
                    return res.status(409).json({
                        success: false,
                        error: manualRes?.message || 'Os números selecionados já estão ocupados.',
                    });
                }

                return res.status(200).json({ success: true, message: 'Reserva manual criada com sucesso!' });
            }

            case 'addWinnerPhoto': {
                const { photo } = payload || {};
                const { data, error } = await supabase.from('winner_photos').insert([photo]).select().single();
                if (error) return res.status(500).json({ error: error.message });
                return res.status(200).json({ success: true, data });
            }

            case 'deleteWinnerPhoto': {
                const { id } = payload || {};
                const { error } = await supabase.from('winner_photos').delete().eq('id', id);
                if (error) return res.status(500).json({ error: error.message });
                return res.status(200).json({ success: true });
            }

            case 'setMaintenanceMode': {
                const { isMaintenance, message } = payload || {};
                const { error } = await supabase
                    .from('system_settings')
                    .upsert([
                        { key: 'maintenance_mode', value: isMaintenance ? 'true' : 'false', updated_at: new Date().toISOString() },
                        { key: 'maintenance_message', value: message || '', updated_at: new Date().toISOString() },
                    ]);
                if (error) return res.status(500).json({ error: error.message });
                return res.status(200).json({ success: true });
            }

            case 'getPaymentConflicts': {
                const { raffleId } = payload || {};
                let q = supabase.from('payment_conflicts').select('*').order('created_at', { ascending: false });
                if (raffleId) q = q.eq('raffle_id', raffleId);
                const { data, error } = await q;
                if (error) return res.status(500).json({ error: error.message });
                return res.status(200).json({ success: true, data: data || [] });
            }

            case 'resolvePaymentConflict': {
                const { id, resolved = true } = payload || {};
                const { error } = await supabase
                    .from('payment_conflicts')
                    .update({ resolved })
                    .eq('id', id);
                if (error) return res.status(500).json({ error: error.message });
                return res.status(200).json({ success: true });
            }

            default:
                return res.status(400).json({ error: `Ação administrativa desconhecida: ${action}` });
        }
    } catch (err: any) {
        console.error('❌ [AdminActions] Erro:', err?.message || err);
        return res.status(500).json({ error: err?.message || 'Erro interno no servidor' });
    }
}
