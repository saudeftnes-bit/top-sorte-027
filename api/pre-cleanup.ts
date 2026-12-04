import {
    VercelRequest,
    VercelResponse,
    getSupabaseServerClient,
    getEfiClient,
    runAutomatedBackgroundSync,
} from './_lib/efi-core.js';

let lastEfiListSweepAt = 0;
const EFI_LIST_COOLDOWN_MS = 20_000;

/**
 * GET/POST /api/pre-cleanup
 * Executado automaticamente antes de carregar/atualizar a grade:
 * 1) Limpa seleções temporárias sem PIX (efi_txid IS NULL).
 * 2) Verifica/cancela na Efí reservas PIX expiradas antes de liberar na grade (sem cooldown!).
 * 3) Quando há cobranças ATIVA recentes, confirma automaticamente pagamentos CONCLUIDA na Efí.
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'GET' && req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    try {
        const supabase = getSupabaseServerClient(true);
        const efipay = getEfiClient();

        const txidParam = typeof req.query?.txid === 'string' && req.query.txid.trim()
            ? req.query.txid.trim()
            : undefined;

        const now = Date.now();
        const skipListByCooldown = !txidParam && now - lastEfiListSweepAt < EFI_LIST_COOLDOWN_MS;
        if (!skipListByCooldown && !txidParam) {
            lastEfiListSweepAt = now;
        }

        const summary = await runAutomatedBackgroundSync(supabase, efipay, {
            lookbackHours: 1,
            skipEfiListIfIdle: skipListByCooldown ? true : true,
            onlyExpiredForTxid: txidParam,
        });

        return res.status(200).json({
            confirmed: summary.confirmedCount + summary.recoveredCount,
            released: summary.releasedCount + summary.expiredTempCount,
            checked: summary.checkedExpiredPix + summary.checkedEfiConcluidas,
            conflicts: summary.conflictsCount,
        });
    } catch (err: any) {
        console.error('❌ [PreCleanup] Erro geral:', err?.message || err);
        return res.status(500).json({ error: 'Erro interno no pre-cleanup', confirmed: 0 });
    }
}
