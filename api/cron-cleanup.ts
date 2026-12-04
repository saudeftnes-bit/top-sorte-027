import {
    VercelRequest,
    VercelResponse,
    getSupabaseServerClient,
    getEfiClient,
    runAutomatedBackgroundSync,
} from './_lib/efi-core.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
    if (req.method !== 'GET' && req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    const cronSecret = (process.env.CRON_SECRET || '').trim();
    const querySecret = typeof req.query?.secret === 'string' ? req.query.secret.trim() : '';
    if (cronSecret && req.headers?.authorization !== `Bearer ${cronSecret}` && querySecret !== cronSecret) {
        return res.status(401).json({ error: 'Unauthorized cron invocation' });
    }

    try {
        const supabase = getSupabaseServerClient(true);
        const efipay = getEfiClient();

        const summary = await runAutomatedBackgroundSync(supabase, efipay, {
            lookbackHours: 2,
            skipEfiListIfIdle: false,
        });

        if (summary.errors.length > 0 && summary.errors.some(e => e.startsWith('expire_old_reservations:'))) {
            return res.status(500).json({
                error: summary.errors.join('; '),
                reconcile: summary,
            });
        }

        return res.status(200).json({
            success: true,
            timestamp: new Date().toISOString(),
            reconcile: {
                checkedEfiConcluidas: summary.checkedEfiConcluidas,
                checkedExpiredPix: summary.checkedExpiredPix,
                confirmedCount: summary.confirmedCount,
                releasedCount: summary.releasedCount,
                recoveredCount: summary.recoveredCount,
                conflictsCount: summary.conflictsCount,
                errors: summary.errors,
            },
            expiredCount: summary.expiredTempCount + summary.releasedCount,
        });
    } catch (error: any) {
        console.error('❌ [Cron] Exceção:', error?.message || error);
        return res.status(500).json({ error: error?.message || 'Unknown error' });
    }
}
