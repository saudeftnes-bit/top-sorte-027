import {
    VercelRequest,
    VercelResponse,
    setCorsHeaders,
    getSupabaseServerClient,
    getEfiClient,
    confirmPaymentAtomic,
} from './_lib/efi-core.js';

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
        const payload = req.body;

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
                    txidSet.add(String(pix.txid));
                }
            }
        }
        const txids = Array.from(txidSet);
        if (txids.length === 0) {
            return res.status(200).json({ status: 'ok', processed: 0 });
        }

        const supabase = getSupabaseServerClient(true);
        const efipay = getEfiClient();
        let hasFailure = false;

        for (const txid of txids) {
            try {
                // Sempre consultar verdade oficial na API da Efí
                const response = await efipay.pixDetailCharge({ txid });
                const status = response.status;
                const paidAt = response.pix?.[0]?.horario || null;

                if (status === 'CONCLUIDA') {
                    const result = await confirmPaymentAtomic(supabase, txid, paidAt);
                    if (result.failed) {
                        // Nunca retornar 200 OK quando falhou gravar reservas pagas:
                        // retornar 500 faz a Efí reenviar o webhook automaticamente.
                        hasFailure = true;
                        console.error(`❌ [Webhook Efi] Falha ao confirmar ${txid}: ${result.errorMessage}`);
                    } else if (result.conflict) {
                        console.error(`🚨 [Webhook Efi] Conflito registrado para ${txid}: ${result.conflicts.join(', ')}`);
                    } else {
                        console.log(`✅ [Webhook Efi] ${txid} confirmado (${result.confirmedCount}/${result.expectedCount}).`);
                    }
                } else {
                    await supabase
                        .from('efi_transactions')
                        .update({
                            status,
                            paid_at: paidAt || null,
                            updated_at: new Date().toISOString(),
                        })
                        .eq('txid', txid)
                        .neq('status', 'CONCLUIDA');
                }
            } catch (err: any) {
                hasFailure = true;
                console.error(`❌ [Webhook Efi] Erro ao processar txid ${txid}:`, err?.message || err);
            }
        }

        if (hasFailure) {
            return res.status(500).json({
                success: false,
                error: 'Falha ao confirmar um ou mais pagamentos no banco de dados.',
            });
        }

        return res.status(200).json({ success: true, processed: txids.length });
    } catch (error: any) {
        console.error('❌ [Webhook Efi] Erro geral:', error?.message || error);
        return res.status(500).json({ error: error?.message || 'Erro interno no webhook' });
    }
}
