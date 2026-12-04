import {
    VercelRequest,
    VercelResponse,
    setCorsHeaders,
    getSupabaseServerClient,
    getEfiClient,
    confirmPaymentAtomic,
} from './_lib/efi-core.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
    setCorsHeaders(res, 'GET,OPTIONS');

    if (req.method === 'OPTIONS') {
        res.status(200).end();
        return;
    }

    if (req.method !== 'GET') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    try {
        const { txid } = req.query || {};
        if (!txid || typeof txid !== 'string') {
            return res.status(400).json({ error: 'txid is required' });
        }

        const efipay = getEfiClient();
        const response = await efipay.pixDetailCharge({ txid });

        const chargeStatus = {
            txid: response.txid || txid,
            status: response.status,
            value: parseFloat(response.valor?.original || '0'),
            paidValue: response.pix ? parseFloat(response.pix[0]?.valor || '0') : 0,
            paidAt: response.pix?.[0]?.horario || null,
            customer: response.devedor,
        };

        if (chargeStatus.status === 'CONCLUIDA') {
            const supabase = getSupabaseServerClient(true);
            const result = await confirmPaymentAtomic(supabase, txid, chargeStatus.paidAt);

            if (result.conflict) {
                return res.status(200).json({
                    success: false,
                    ...chargeStatus,
                    status: 'CONFLICT',
                    conflict: true,
                    conflicts: result.conflicts,
                    message: `Os números ${result.conflicts.join(', ')} já haviam sido confirmados para outro comprador antes da compensação deste PIX. Entre em contato com o suporte para reembolso ou troca.`,
                });
            }

            if (result.failed) {
                // Nunca exibir falso "Pagamento Confirmado!" ao cliente se o banco não gravou 100% das cotas.
                // 503 mantém o polling tentando automaticamente a cada 3s.
                return res.status(503).json({
                    success: false,
                    error: result.errorMessage || 'Pagamento identificado, finalizando registro na grade. Aguarde...',
                });
            }
        } else if (
            chargeStatus.status === 'REMOVIDA_PELO_USUARIO_RECEBEDOR' ||
            chargeStatus.status === 'REMOVIDA_PELO_PSP'
        ) {
            const supabase = getSupabaseServerClient(true);
            await supabase
                .from('efi_transactions')
                .update({
                    status: chargeStatus.status,
                    updated_at: new Date().toISOString(),
                })
                .eq('txid', txid)
                .neq('status', 'CONCLUIDA');

            await supabase.rpc('release_verified_expired_pix', {
                p_txid: txid,
                p_delete: false,
            });
        }

        return res.status(200).json({
            success: true,
            ...chargeStatus,
        });
    } catch (error: any) {
        console.error('❌ [API Efi Status] Erro:', error?.message || error);
        return res.status(500).json({
            error: error?.message || 'Erro ao consultar status',
        });
    }
}
