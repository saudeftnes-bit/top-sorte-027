import {
    VercelRequest,
    VercelResponse,
    setCorsHeaders,
    getSupabaseServerClient,
    getEfiClient,
    confirmPaymentAtomic,
} from './_lib/efi-core.js';

const inFlightWebhookTxids = new Map<string, Promise<'ok' | 'retry'>>();

function parseWebhookBody(rawBody: any): any {
    if (!rawBody) return null;
    if (typeof rawBody === 'string') {
        try {
            return JSON.parse(rawBody);
        } catch {
            return null;
        }
    }
    return rawBody;
}

async function processSingleTxid(
    supabase: ReturnType<typeof getSupabaseServerClient>,
    efipay: ReturnType<typeof getEfiClient>,
    txid: string
): Promise<'ok' | 'retry'> {
    const existing = inFlightWebhookTxids.get(txid);
    if (existing) {
        return existing;
    }

    const promise = (async (): Promise<'ok' | 'retry'> => {
        let leaseAcquired = false;
        try {
            // Lease distribuído no Postgres (protege contra concorrência entre instâncias serverless)
            const { data: claimData, error: claimErr } = await supabase.rpc('claim_efi_txid_processing', {
                p_txid: txid,
                p_lease_seconds: 20,
            });

            if (claimErr) {
                console.warn(`⚠️ [Webhook Efi] Falha ao adquirir lease para ${txid}, seguindo com lock de confirmação:`, claimErr.message);
            } else if (claimData?.already_concluida) {
                return 'ok';
            } else if (claimData && claimData.claimed === false) {
                // Outra instância serverless está processando este txid agora — aguarda brevemente e re-verifica
                await new Promise(resolve => setTimeout(resolve, 800));
                const { data: recheck } = await supabase.rpc('claim_efi_txid_processing', {
                    p_txid: txid,
                    p_lease_seconds: 20,
                });
                if (recheck?.already_concluida) {
                    return 'ok';
                }
                if (!recheck?.claimed) {
                    return 'retry';
                }
                leaseAcquired = true;
            } else if (claimData?.claimed) {
                leaseAcquired = true;
            }

            // Sempre consultar verdade oficial na API da Efí
            const response = await efipay.pixDetailCharge({ txid });
            const status = response.status;
            const paidAt = response.pix?.[0]?.horario || null;

            if (status === 'CONCLUIDA') {
                const result = await confirmPaymentAtomic(supabase, txid, paidAt);
                if (result.failed) {
                    console.error(`❌ [Webhook Efi] Falha ao confirmar ${txid}: ${result.errorMessage}`);
                    return 'retry';
                }
                if (result.conflict) {
                    console.error(`🚨 [Webhook Efi] Inconsistência/conflito registrado para ${txid}: ${result.conflicts.join(', ')}`);
                } else {
                    console.log(`✅ [Webhook Efi] ${txid} confirmado (${result.confirmedCount}/${result.expectedCount}).`);
                }
                return 'ok';
            }

            await supabase
                .from('efi_transactions')
                .update({
                    status,
                    paid_at: paidAt || null,
                    updated_at: new Date().toISOString(),
                })
                .eq('txid', txid)
                .not('status', 'in', '("CONCLUIDA","INCONSISTENTE")');

            return 'ok';
        } catch (err: any) {
            console.error(`❌ [Webhook Efi] Erro ao processar txid ${txid}:`, err?.message || err);
            return 'retry';
        } finally {
            if (leaseAcquired) {
                try {
                    await supabase.rpc('release_efi_txid_processing', { p_txid: txid });
                } catch {
                    // Lease expira automaticamente em 20s
                }
            }
            inFlightWebhookTxids.delete(txid);
        }
    })();

    inFlightWebhookTxids.set(txid, promise);
    return promise;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
    setCorsHeaders(res, 'GET,OPTIONS,POST,PUT');

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    // GET ou PUT - Verificação do webhook pela Efí
    if (req.method === 'GET' || req.method === 'PUT') {
        return res.status(200).json({ status: 'ok', webhook: 'active' });
    }

    if (req.method !== 'POST') {
        return res.status(200).json({ status: 'ok' });
    }

    try {
        const payload = parseWebhookBody(req.body);

        if (!payload || Object.keys(payload).length === 0) {
            return res.status(200).json({ status: 'ok' });
        }

        if (!payload.pix && !payload.pixQrcode) {
            return res.status(200).json({ status: 'ok', message: 'payload recebido' });
        }

        const txidSet = new Set<string>();
        if (Array.isArray(payload.pix)) {
            for (const pix of payload.pix) {
                if (pix?.txid) {
                    txidSet.add(String(pix.txid).trim());
                }
            }
        }
        const txids = Array.from(txidSet).filter(Boolean);
        if (txids.length === 0) {
            return res.status(200).json({ status: 'ok', processed: 0 });
        }

        const supabase = getSupabaseServerClient(true);
        const efipay = getEfiClient();
        let hasFailure = false;

        for (const txid of txids) {
            const outcome = await processSingleTxid(supabase, efipay, txid);
            if (outcome === 'retry') {
                hasFailure = true;
            }
        }

        if (hasFailure) {
            return res.status(500).json({
                success: false,
                error: 'Falha ou concorrência ao confirmar um ou mais pagamentos no banco de dados.',
            });
        }

        return res.status(200).json({ success: true, processed: txids.length });
    } catch (error: any) {
        console.error('❌ [Webhook Efi] Erro geral:', error?.message || error);
        return res.status(500).json({ error: error?.message || 'Erro interno no webhook' });
    }
}
