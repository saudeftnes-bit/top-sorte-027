import {
    VercelRequest,
    VercelResponse,
    setCorsHeaders,
    getSupabaseServerClient,
    verifyAdminAuth,
} from './_lib/efi-core.js';

/**
 * POST /api/admin-actions
 * Gateway autenticado (HMAC token de /api/admin-login) para todas as operações de escrita do painel Admin.
 * Executa com SUPABASE_SERVICE_ROLE_KEY no servidor, permitindo manter RLS estrito no banco.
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

                // 1. Código sequencial persistente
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

                // 2. Garantir no máximo uma rifa ativa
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
                // Histórico financeiro NÃO é mais destruído automaticamente por pruneOldRaffles!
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

                let { error } = await supabase.from('raffles').delete().eq('id', id);
                if (error && (error.code === '23503' || error.message?.includes('foreign key'))) {
                    await supabase.from('efi_transactions').delete().eq('raffle_id', id);
                    await supabase.from('reservations').delete().eq('raffle_id', id);
                    const retry = await supabase.from('raffles').delete().eq('id', id);
                    error = retry.error;
                }
                if (error) return res.status(500).json({ error: error.message });
                return res.status(200).json({ success: true });
            }

            case 'resetRaffleNumbers': {
                const { raffleId } = payload || {};
                if (!raffleId) return res.status(400).json({ error: 'raffleId obrigatório.' });

                const { data, error } = await supabase
                    .from('reservations')
                    .delete()
                    .eq('raffle_id', raffleId)
                    .select('id');

                if (error) return res.status(500).json({ error: error.message });
                return res.status(200).json({ success: true, deletedCount: data?.length || 0 });
            }

            case 'updateReservationStatus': {
                const { id, status } = payload || {};
                if (!id || !status) return res.status(400).json({ error: 'Parâmetros inválidos.' });

                const updates: any = { status, updated_at: new Date().toISOString() };
                if (status === 'paid') {
                    updates.expires_at = null;
                    const { data: resData } = await supabase
                        .from('reservations')
                        .select('raffle_id, payment_amount')
                        .eq('id', id)
                        .maybeSingle();

                    if (resData && !(Number(resData.payment_amount) > 0)) {
                        const { data: raffleData } = await supabase
                            .from('raffles')
                            .select('price_per_number')
                            .eq('id', resData.raffle_id)
                            .maybeSingle();

                        if (raffleData && Number(raffleData.price_per_number) > 0) {
                            updates.payment_amount = Number(raffleData.price_per_number);
                        }
                    }
                }

                const { error } = await supabase.from('reservations').update(updates).eq('id', id);
                if (error) return res.status(500).json({ error: error.message });
                return res.status(200).json({ success: true });
            }

            case 'confirmManualPayment': {
                const { id, amount } = payload || {};
                if (!id) return res.status(400).json({ error: 'ID obrigatório.' });

                const { error } = await supabase
                    .from('reservations')
                    .update({
                        status: 'paid',
                        payment_amount: amount,
                        expires_at: null,
                        updated_at: new Date().toISOString(),
                    })
                    .eq('id', id);

                if (error) return res.status(500).json({ error: error.message });
                return res.status(200).json({ success: true });
            }

            case 'reactivateReservation': {
                const { id, timeoutMinutes = 5 } = payload || {};
                if (!id) return res.status(400).json({ error: 'ID obrigatório.' });

                const newExpiresAt = new Date(Date.now() + Number(timeoutMinutes) * 60 * 1000).toISOString();
                const { error } = await supabase
                    .from('reservations')
                    .update({
                        status: 'pending',
                        expires_at: newExpiresAt,
                        updated_at: new Date().toISOString(),
                    })
                    .eq('id', id);

                if (error) return res.status(500).json({ error: error.message });
                return res.status(200).json({ success: true });
            }

            case 'deleteReservations': {
                const { ids } = payload || {};
                if (!Array.isArray(ids) || ids.length === 0) {
                    return res.status(200).json({ success: true, deletedCount: 0 });
                }

                const { data, error } = await supabase
                    .from('reservations')
                    .delete()
                    .in('id', ids)
                    .select('id');

                if (error) return res.status(500).json({ error: error.message });
                return res.status(200).json({ success: true, deletedCount: data?.length || 0 });
            }

            case 'createManualReservation': {
                const { raffleId, buyerName, buyerPhone, numbers, status = 'paid', buyerEmail, paymentAmount = 0 } = payload || {};
                if (!raffleId || !buyerName || !Array.isArray(numbers) || numbers.length === 0) {
                    return res.status(400).json({ error: 'Dados da reserva manual inválidos.' });
                }

                const { data: existing, error: checkErr } = await supabase
                    .from('reservations')
                    .select('number')
                    .eq('raffle_id', raffleId)
                    .in('number', numbers)
                    .neq('status', 'cancelled');

                if (checkErr) return res.status(500).json({ error: checkErr.message });
                if (existing && existing.length > 0) {
                    const taken = existing.map((r: any) => r.number).join(', ');
                    return res.status(409).json({
                        success: false,
                        error: `Os seguintes números já estão ocupados: ${taken}`,
                    });
                }

                const expiresAt = status === 'pending'
                    ? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
                    : null;

                const rows = numbers.map((num: string) => ({
                    raffle_id: raffleId,
                    number: String(num).trim(),
                    buyer_name: buyerName,
                    buyer_phone: buyerPhone || '',
                    buyer_email: buyerEmail || null,
                    status,
                    payment_method: 'manual',
                    payment_amount: paymentAmount,
                    expires_at: expiresAt,
                    updated_at: new Date().toISOString(),
                }));

                const { error: upsertErr } = await supabase
                    .from('reservations')
                    .upsert(rows, { onConflict: 'raffle_id, number' });

                if (upsertErr) return res.status(500).json({ error: upsertErr.message });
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
