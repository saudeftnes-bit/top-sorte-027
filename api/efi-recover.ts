import {
    VercelRequest,
    VercelResponse,
    setCorsHeaders,
    getSupabaseServerClient,
    getEfiClient,
    verifyAdminAuth,
    reconcileEfiWithDatabase,
} from './_lib/efi-core.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
    setCorsHeaders(res, 'POST,OPTIONS');

    if (req.method === 'OPTIONS') return res.status(200).end();
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    if (!verifyAdminAuth(req)) {
        return res.status(401).json({ error: 'Não autorizado' });
    }

    try {
        const supabase = getSupabaseServerClient(true);
        const efipay = getEfiClient();
        const { txid: queryTxid, raffle_id: queryRaffleId, hours } = req.query || {};

        const lookbackHours = Math.min(Math.max(Number(hours) || 72, 1), 720);

        const summary = await reconcileEfiWithDatabase(supabase, efipay, {
            lookbackHours,
            raffleId: queryRaffleId ? String(queryRaffleId) : undefined,
            txid: queryTxid ? String(queryTxid) : undefined,
            checkExpiringReservations: true,
            checkAllActiveInDb: true,
        });

        return res.status(200).json({
            success: summary.errors.length === 0,
            ...summary,
        });
    } catch (error: any) {
        console.error('❌ [Recovery] Erro geral:', error?.message || error);
        return res.status(500).json({ error: error?.message || 'Erro interno na reconciliação' });
    }
}
