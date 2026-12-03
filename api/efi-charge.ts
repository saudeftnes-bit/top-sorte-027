import {
    VercelRequest,
    VercelResponse,
    setCorsHeaders,
    getSupabaseServerClient,
    getEfiClient,
    cancelEfiChargeSafely,
    confirmPaymentAtomic,
} from './_lib/efi-core.js';

function generateTxid(): string {
    const timestamp = Date.now().toString(36);
    const random = Math.random().toString(36).substring(2, 15);
    return `TS${timestamp}${random}`.substring(0, 35).toUpperCase();
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
    setCorsHeaders(res, 'GET,OPTIONS,PATCH,DELETE,POST,PUT');

    if (req.method === 'OPTIONS') {
        res.status(200).end();
        return;
    }

    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    let createdTxid: string | null = null;
    let lockAcquired = false;
    let lockRaffleId = '';
    let lockNumbers: string[] = [];
    let lockSessionId = '';
    let supabase: ReturnType<typeof getSupabaseServerClient> | null = null;
    let efipay: ReturnType<typeof getEfiClient> | null = null;

    try {
        const { raffleId, numbers: rawNumbers, buyer, totalPrice, paymentTimeout, sessionId } = req.body || {};

        const numbers = Array.from(
            new Set((rawNumbers || []).map((n: any) => String(n).trim()))
        ).filter((n): n is string => Boolean(n));

        const cleanBuyerName = String(buyer?.name || '').trim();
        const cleanBuyerPhone = String(buyer?.phone || '').trim();
        const cleanBuyerEmail = String(buyer?.email || '').trim();
        const cleanSessionId = String(sessionId || '').trim();
        const price = parseFloat(totalPrice);

        if (!raffleId || numbers.length === 0 || !cleanBuyerName || isNaN(price) || price <= 0) {
            return res.status(400).json({ error: 'Dados inválidos ou nenhum número válido selecionado.' });
        }

        supabase = getSupabaseServerClient(true);
        efipay = getEfiClient();

        // 1. Validar rifa e preço oficial no servidor
        const { data: raffle, error: raffleErr } = await supabase
            .from('raffles')
            .select('*')
            .eq('id', raffleId)
            .single();

        if (raffleErr || !raffle) {
            return res.status(404).json({ error: 'Rifa não encontrada.' });
        }

        if (raffle.status !== 'active') {
            return res.status(400).json({ error: 'Esta rifa não está ativa para compras no momento.' });
        }

        if (raffle.raffle_type === 'brinde') {
            return res.status(400).json({ error: 'Rifas do tipo brinde não aceitam cobrança PIX.' });
        }

        const expectedTotal = Number((Number(raffle.price_per_number) * numbers.length).toFixed(2));
        if (isNaN(expectedTotal) || expectedTotal <= 0 || Math.abs(price - expectedTotal) > 0.01) {
            return res.status(400).json({
                error: 'O valor da cobrança não confere com o preço oficial das cotas.',
            });
        }

        // Alinhar expiração da Efí com a rifa (mínimo 3 min) e dar +2 min de buffer no banco
        // para cobrir pagamentos feitos no último segundo antes do QR vencer na Efí.
        const timeoutMinutes = Math.max(Number(raffle.payment_timeout) || Number(paymentTimeout) || 15, 3);
        const efiExpirationSeconds = timeoutMinutes * 60;
        const dbLockSeconds = efiExpirationSeconds + 120;

        lockRaffleId = raffleId;
        lockNumbers = numbers;
        lockSessionId = cleanSessionId;

        // 2. Bloqueio atômico determinístico no Postgres (sem deadlock e sem apagar txid ativo)
        const acquireLock = () =>
            supabase!.rpc('lock_numbers_for_pix', {
                p_raffle_id: raffleId,
                p_numbers: numbers,
                p_buyer_name: cleanBuyerName,
                p_buyer_phone: cleanBuyerPhone,
                p_buyer_email: cleanBuyerEmail,
                p_session_id: cleanSessionId,
                p_timeout_seconds: dbLockSeconds,
            });

        let { data: lockResult, error: lockErr } = await acquireLock();

        if (lockErr) {
            console.error('❌ [API Efi Charge] Erro em lock_numbers_for_pix:', lockErr);
            return res.status(409).json({
                error: 'Não foi possível reservar os números selecionados. Por favor, tente novamente.',
                code: 'LOCK_FAILED',
            });
        }

        // 2b. Reuso idempotente se esta sessão já tem uma cobrança ATIVA para estes mesmos números
        if (lockResult?.success && lockResult?.reused && lockResult?.existing_txid) {
            const existingTxid = String(lockResult.existing_txid);
            const { data: existingTx } = await supabase
                .from('efi_transactions')
                .select('txid, status, pix_copia_cola, qr_code_url, expires_at')
                .eq('txid', existingTxid)
                .maybeSingle();

            let efiDetail: any = null;
            try {
                efiDetail = await efipay.pixDetailCharge({ txid: existingTxid });
            } catch (e: any) {
                console.warn(`⚠️ [API Efi Charge] Erro ao consultar txid reutilizável ${existingTxid}:`, e?.message || e);
            }

            if (efiDetail?.status === 'CONCLUIDA') {
                await confirmPaymentAtomic(supabase, existingTxid, efiDetail.pix?.[0]?.horario || null);
                return res.status(409).json({
                    error: 'O pagamento PIX anterior para estes números já foi confirmado!',
                    code: 'NUMBERS_TAKEN',
                    blockedNumbers: numbers,
                });
            }

            const existingExpMs = existingTx?.expires_at ? new Date(existingTx.expires_at).getTime() : 0;
            const hasRemainingTime = existingExpMs > Date.now() + 30_000;

            if (
                efiDetail?.status === 'ATIVA' &&
                existingTx?.pix_copia_cola &&
                existingTx?.qr_code_url &&
                hasRemainingTime
            ) {
                console.log(`♻️ [API Efi Charge] Reutilizando PIX ativo ${existingTxid} para ${numbers.join(', ')}`);
                // Exibir ao cliente prazo alinhado com a Efí (não além do QR)
                const userFacingExp = new Date(Math.min(existingExpMs, Date.now() + efiExpirationSeconds * 1000)).toISOString();
                return res.status(200).json({
                    success: true,
                    reused: true,
                    txid: existingTx.txid,
                    qrCode: existingTx.qr_code_url,
                    pixCopiaCola: existingTx.pix_copia_cola,
                    expiresAt: userFacingExp,
                });
            }

            // Se a cobrança anterior venceu ou foi removida na Efí, cancelar a reserva pendente antiga e re-travar
            if (efiDetail && efiDetail.status !== 'ATIVA') {
                await supabase
                    .from('efi_transactions')
                    .update({ status: efiDetail.status, updated_at: new Date().toISOString() })
                    .eq('txid', existingTxid);
            } else if (efiDetail?.status === 'ATIVA') {
                await cancelEfiChargeSafely(efipay, existingTxid);
                await supabase
                    .from('efi_transactions')
                    .update({ status: 'REMOVIDA_PELO_USUARIO_RECEBEDOR', updated_at: new Date().toISOString() })
                    .eq('txid', existingTxid);
            }

            await supabase
                .from('reservations')
                .update({ status: 'cancelled', updated_at: new Date().toISOString() })
                .eq('raffle_id', raffleId)
                .eq('efi_txid', existingTxid)
                .eq('status', 'pending');

            const retryLock = await acquireLock();
            lockResult = retryLock.data;
            lockErr = retryLock.error;
            if (lockErr) {
                return res.status(409).json({
                    error: 'Não foi possível reservar os números selecionados. Tente novamente.',
                    code: 'LOCK_FAILED',
                });
            }
        }

        if (!lockResult || lockResult.success === false) {
            const blocked = lockResult?.numbers || [];
            const list = blocked.join(', ');
            return res.status(409).json({
                error:
                    lockResult?.code === 'ACTIVE_PIX_EXISTS'
                        ? lockResult.message
                        : blocked.length > 0
                        ? `Os números ${list} já estão ocupados por outro comprador. Por favor, selecione outros números.`
                        : lockResult?.message || 'Um ou mais números selecionados não estão mais disponíveis.',
                blockedNumbers: blocked,
                code: lockResult?.code || 'NUMBERS_TAKEN',
            });
        }

        lockAcquired = true;

        // 3. Criar cobrança PIX na Efí
        const txid = generateTxid();
        const body: any = {
            calendario: { expiracao: efiExpirationSeconds },
            valor: { original: expectedTotal.toFixed(2) },
            chave: process.env.EFI_PIX_KEY,
            solicitacaoPagador: 'Pagamento Top Sorte - Rifas',
            infoAdicionais: [{ nome: 'Cliente', valor: cleanBuyerName.slice(0, 50) }],
        };

        if (buyer?.cpf) {
            body.devedor = { cpf: String(buyer.cpf).replace(/\D/g, ''), nome: cleanBuyerName };
        } else if (buyer?.cnpj) {
            body.devedor = { cnpj: String(buyer.cnpj).replace(/\D/g, ''), nome: cleanBuyerName };
        }

        const chargeResponse = await efipay.pixCreateImmediateCharge({ txid }, body);
        createdTxid = chargeResponse.txid || txid;

        const qrCodeResponse = await efipay.pixGenerateQRCode({ id: chargeResponse.loc.id });

        const userExpiresAt = new Date(Date.now() + efiExpirationSeconds * 1000).toISOString();
        const dbExpiresAt = new Date(Date.now() + dbLockSeconds * 1000).toISOString();

        // 4. Finalizar atomicamente em UMA transação no Postgres (efi_transactions + vínculo efi_txid + verificação de contagem)
        const { data: finalizeData, error: finalizeErr } = await supabase.rpc('finalize_pix_charge_lock', {
            p_txid: createdTxid,
            p_raffle_id: raffleId,
            p_amount: expectedTotal,
            p_status: chargeResponse.status || 'ATIVA',
            p_pix_copia_cola: qrCodeResponse.qrcode,
            p_qr_code_url: qrCodeResponse.imagemQrcode,
            p_buyer_name: cleanBuyerName,
            p_buyer_phone: cleanBuyerPhone,
            p_buyer_email: cleanBuyerEmail,
            p_session_id: cleanSessionId,
            p_numbers: numbers,
            p_expires_at: dbExpiresAt,
        });

        if (finalizeErr || !finalizeData?.success) {
            console.error('❌ [API Efi Charge] Falha atômica em finalize_pix_charge_lock:', finalizeErr || finalizeData);
            if (createdTxid) {
                await cancelEfiChargeSafely(efipay, createdTxid);
                createdTxid = null;
            }
            await supabase.rpc('release_pix_lock', {
                p_raffle_id: raffleId,
                p_numbers: numbers,
                p_session_id: cleanSessionId,
            });
            return res.status(500).json({
                error: 'Não foi possível confirmar o travamento dos números no banco. Nenhuma cobrança foi gerada; tente novamente.',
            });
        }

        console.log(`✅ [API Efi Charge] Cobrança ${createdTxid} vinculada atomicamente a ${finalizeData.bound_count}/${numbers.length} números.`);

        return res.status(200).json({
            success: true,
            txid: createdTxid,
            qrCode: qrCodeResponse.imagemQrcode,
            pixCopiaCola: qrCodeResponse.qrcode,
            expiresAt: userExpiresAt,
        });
    } catch (error: any) {
        console.error('❌ [API Efi Charge] Erro:', error);

        // Rollback completo: nunca deixar QR Code ativo na Efí nem lock órfão sem txid
        if (createdTxid && efipay) {
            await cancelEfiChargeSafely(efipay, createdTxid);
        }
        if (lockAcquired && supabase && lockRaffleId && lockNumbers.length > 0) {
            try {
                await supabase.rpc('release_pix_lock', {
                    p_raffle_id: lockRaffleId,
                    p_numbers: lockNumbers,
                    p_session_id: lockSessionId,
                });
            } catch (rbErr) {
                console.error('❌ [API Efi Charge] Erro ao liberar lock após falha:', rbErr);
            }
        }

        return res.status(500).json({
            error: error?.message || 'Erro ao processar pagamento',
            details: error?.response?.data || error?.mensagem || null,
        });
    }
}
