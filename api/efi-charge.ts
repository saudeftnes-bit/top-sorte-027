import {
    VercelRequest,
    VercelResponse,
    setCorsHeaders,
    getSupabaseServerClient,
    getEfiClient,
    cancelEfiChargeSafely,
    confirmPaymentAtomic,
    verifyAndReleasePixTxid,
} from './_lib/efi-core.js';

function generateTxid(): string {
    const timestamp = Date.now().toString(36);
    const random = Math.random().toString(36).substring(2, 15);
    return `TS${timestamp}${random}`.substring(0, 35).toUpperCase();
}

function isValidGridNumbers(numbers: string[], totalNumbers?: number | null): string | null {
    const total = Number(totalNumbers || 0);
    if (!total || total <= 0) return null;

    const padLength = total > 1000 ? 4 : total > 100 ? 3 : 2;
    for (const num of numbers) {
        if (!/^\d+$/.test(num) || num.length !== padLength) {
            return `Número inválido na seleção: ${num}`;
        }
        const parsed = parseInt(num, 10);
        if (isNaN(parsed) || parsed < 0 || parsed >= total) {
            return `Número fora da grade deste sorteio: ${num}`;
        }
    }
    return null;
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

        if (!raffleId || numbers.length === 0 || !cleanBuyerName || !cleanSessionId || isNaN(price) || price <= 0) {
            return res.status(400).json({ error: 'Dados inválidos, sessão ausente ou nenhum número válido selecionado.' });
        }

        supabase = getSupabaseServerClient(true);
        efipay = getEfiClient();

        // 1. Validar rifa, grade oficial e preço oficial no servidor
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

        const gridValidationError = isValidGridNumbers(numbers, raffle.total_numbers);
        if (gridValidationError) {
            return res.status(400).json({ error: gridValidationError });
        }

        const expectedTotal = Number((Number(raffle.price_per_number) * numbers.length).toFixed(2));
        if (isNaN(expectedTotal) || expectedTotal <= 0 || Math.abs(price - expectedTotal) > 0.01) {
            return res.status(400).json({
                error: 'O valor da cobrança não confere com o preço oficial das cotas.',
            });
        }

        // Expiração alinhada entre Efí e banco (mínimo 3 min)
        const timeoutMinutes = Math.max(Number(raffle.payment_timeout) || Number(paymentTimeout) || 15, 3);
        const efiExpirationSeconds = timeoutMinutes * 60;
        const dbLockSeconds = efiExpirationSeconds;

        lockRaffleId = raffleId;
        lockNumbers = numbers;
        lockSessionId = cleanSessionId;

        // 2. Bloqueio atômico determinístico no Postgres (serializado por advisory lock 64-bit)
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

        // 2a. Se algum número estava preso em PIX expirado de outro comprador, verificar/cancelar na Efí antes de tentar novamente
        if (lockResult?.code === 'EXPIRED_PIX_NEEDS_CHECK' && Array.isArray(lockResult.expired_txids)) {
            for (const expTxid of lockResult.expired_txids) {
                const verifyRes = await verifyAndReleasePixTxid(supabase, efipay, String(expTxid));
                if (verifyRes.outcome === 'error' || verifyRes.outcome === 'still_active') {
                    return res.status(503).json({
                        error: 'Não foi possível confirmar o encerramento de uma reserva anterior na Efí. Tente novamente em instantes.',
                    });
                }
            }

            const retryAfterExpired = await acquireLock();
            lockResult = retryAfterExpired.data;
            lockErr = retryAfterExpired.error;
            if (lockErr) {
                return res.status(409).json({
                    error: 'Não foi possível reservar os números selecionados. Tente novamente.',
                    code: 'LOCK_FAILED',
                });
            }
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
                console.error(`❌ [API Efi Charge] Falha ao consultar txid reutilizável ${existingTxid} na Efí:`, e?.message || e);
                return res.status(503).json({
                    error: 'Não foi possível verificar sua cobrança PIX anterior na Efí. Tente novamente em instantes.',
                });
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
            const remainingMs = existingExpMs - Date.now();
            const hasRemainingTime = remainingMs > 30_000;

            if (
                efiDetail?.status === 'ATIVA' &&
                existingTx?.pix_copia_cola &&
                existingTx?.qr_code_url &&
                hasRemainingTime
            ) {
                console.log(`♻️ [API Efi Charge] Reutilizando PIX ativo ${existingTxid} para ${numbers.join(', ')}`);
                const userFacingExp = new Date(Math.min(existingExpMs, Date.now() + efiExpirationSeconds * 1000)).toISOString();
                return res.status(200).json({
                    success: true,
                    reused: true,
                    txid: existingTx.txid,
                    qrCode: existingTx.qr_code_url,
                    pixCopiaCola: existingTx.pix_copia_cola,
                    expiresAt: userFacingExp,
                    expiresInSeconds: Math.max(Math.floor(remainingMs / 1000), 1),
                });
            }

            // Cobrança anterior venceu, foi removida ou está com menos de 30s -> verificar/cancelar na Efí antes de liberar
            const releaseRes = await verifyAndReleasePixTxid(supabase, efipay, existingTxid, {
                allowUnexpired: true,
            });

            if (releaseRes.outcome === 'paid') {
                return res.status(409).json({
                    error: 'O pagamento PIX anterior para estes números já foi confirmado!',
                    code: 'NUMBERS_TAKEN',
                    blockedNumbers: numbers,
                });
            }

            if (releaseRes.outcome !== 'released') {
                return res.status(503).json({
                    error: 'Não foi possível encerrar a cobrança PIX anterior na Efí. Tente novamente em instantes.',
                });
            }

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

        const expiresAtIso = new Date(Date.now() + efiExpirationSeconds * 1000).toISOString();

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
            p_expires_at: expiresAtIso,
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
            expiresAt: expiresAtIso,
            expiresInSeconds: efiExpirationSeconds,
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
