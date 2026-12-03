import crypto from 'crypto';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import EfiPay from 'sdk-node-apis-efi';

export type VercelRequest = any;
export type VercelResponse = any;

export interface ConfirmPaymentResult {
    ok: boolean;
    conflict: boolean;
    failed: boolean;
    updated: number;
    confirmedCount: number;
    expectedCount: number;
    conflicts: string[];
    errorMessage?: string;
}

export interface ReconcileSummary {
    checkedEfiConcluidas: number;
    checkedActiveTxids: number;
    checkedExpiringReservations: number;
    confirmedCount: number;
    recoveredCount: number;
    conflictsCount: number;
    errors: string[];
    details: Array<{
        txid: string;
        source: 'efi_list' | 'active_db' | 'expiring_reservation' | 'incomplete_concluida';
        status: string;
        confirmedCount: number;
        expectedCount: number;
        conflicts: string[];
    }>;
}

export function setCorsHeaders(res: VercelResponse, methods: string = 'GET,OPTIONS,POST') {
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', methods);
    res.setHeader(
        'Access-Control-Allow-Headers',
        'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version, Authorization, x-admin-key'
    );
}

export function hasServiceRoleKey(): boolean {
    return Boolean((process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim());
}

export function getSupabaseServerClient(requireServiceRole: boolean = false): SupabaseClient {
    const url = (process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || '').trim();
    const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
    const anonKey = (process.env.VITE_SUPABASE_ANON_KEY || '').trim();

    if (!url) {
        throw new Error('VITE_SUPABASE_URL / SUPABASE_URL não configurada no servidor.');
    }

    if (requireServiceRole && !serviceRoleKey) {
        throw new Error('SUPABASE_SERVICE_ROLE_KEY não configurada no servidor Vercel.');
    }

    const key = serviceRoleKey || anonKey;
    if (!key) {
        throw new Error('Chave do Supabase não configurada no servidor.');
    }

    return createClient(url, key, {
        auth: {
            persistSession: false,
            autoRefreshToken: false,
        },
    });
}

export function getEfiClient() {
    return new EfiPay({
        sandbox: process.env.EFI_SANDBOX === 'true',
        client_id: (process.env.EFI_CLIENT_ID || '').trim(),
        client_secret: (process.env.EFI_CLIENT_SECRET || '').trim(),
        certificate: (process.env.EFI_CERTIFICATE_BASE64 || '').trim(),
        cert_base64: true,
        validateMtls: false,
    });
}

/**
 * Verifica autenticação administrativa via:
 * 1) Header `Authorization: Bearer <token_assinado_por_admin_login>`
 * 2) Header `x-admin-key` igual a ADMIN_PASSWORD / VITE_ADMIN_PASSWORD
 */
export function verifyAdminAuth(req: VercelRequest): boolean {
    const serverPassword = (process.env.ADMIN_PASSWORD || process.env.VITE_ADMIN_PASSWORD || '').trim();
    if (!serverPassword) return false;

    const adminKey = req.headers?.['x-admin-key'];
    if (typeof adminKey === 'string' && adminKey.trim().length > 0) {
        const providedHash = crypto.createHash('sha256').update(adminKey.trim()).digest();
        const expectedHash = crypto.createHash('sha256').update(serverPassword).digest();
        if (crypto.timingSafeEqual(providedHash, expectedHash)) {
            return true;
        }
    }

    const authHeader = req.headers?.['authorization'];
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
        const token = authHeader.slice(7).trim();
        const dotIdx = token.indexOf('.');
        if (dotIdx <= 0) return false;

        const payloadB64 = token.slice(0, dotIdx);
        const sigHex = token.slice(dotIdx + 1);

        try {
            const payloadStr = Buffer.from(payloadB64, 'base64').toString('utf8');
            const expectedSigHex = crypto
                .createHmac('sha256', serverPassword)
                .update(payloadStr)
                .digest('hex');

            const sigBuf = Buffer.from(sigHex, 'hex');
            const expectedBuf = Buffer.from(expectedSigHex, 'hex');
            if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
                return false;
            }

            const parsed = JSON.parse(payloadStr);
            if (parsed?.role !== 'admin' || !parsed?.exp || Number(parsed.exp) <= Date.now()) {
                return false;
            }
            return true;
        } catch {
            return false;
        }
    }

    return false;
}

/**
 * Cancela/remove cobrança na Efí caso o banco não consiga travar/vincular as cotas.
 * Evita QR Code pagável órfão sem reserva correspondente no banco.
 */
export async function cancelEfiChargeSafely(efipay: any, txid: string): Promise<boolean> {
    try {
        await efipay.pixUpdateCharge(
            { txid },
            { status: 'REMOVIDA_PELO_USUARIO_RECEBEDOR' }
        );
        console.log(`🧹 [EFI Rollback] Cobrança ${txid} removida na Efí com sucesso.`);
        return true;
    } catch (err: any) {
        console.error(`❌ [EFI Rollback] Falha ao remover cobrança ${txid} na Efí:`, err?.message || err);
        return false;
    }
}

/**
 * Confirma pagamento de forma estritamente atômica via RPC confirm_efi_payment.
 * Nunca retorna ok=true se a gravação no banco falhou ou ficou incompleta sem conflito.
 */
export async function confirmPaymentAtomic(
    supabase: SupabaseClient,
    txid: string,
    paidAt?: string | null
): Promise<ConfirmPaymentResult> {
    const { data, error } = await supabase.rpc('confirm_efi_payment', {
        p_txid: txid,
        p_paid_at: paidAt || new Date().toISOString(),
    });

    if (error || !data) {
        const msg = error?.message || 'confirm_efi_payment retornou resposta vazia';
        console.error(`❌ [Confirm Payment] Falha na RPC confirm_efi_payment para ${txid}:`, msg);
        return {
            ok: false,
            conflict: false,
            failed: true,
            updated: 0,
            confirmedCount: 0,
            expectedCount: 0,
            conflicts: [],
            errorMessage: msg,
        };
    }

    const conflicts: string[] = Array.isArray(data.conflicts) ? data.conflicts : [];
    const confirmedCount = Number(data.confirmed_count ?? data.alreadyPaid ?? data.updated ?? 0);
    const expectedCount = Number(data.expected_count ?? confirmedCount);
    const updated = Number(data.updated ?? 0);
    const allConfirmed = Boolean(data.all_confirmed);

    if (conflicts.length > 0) {
        console.error(`🚨 [Confirm Payment] CONFLITO em ${txid} nos números: ${conflicts.join(', ')}`);
        return {
            ok: false,
            conflict: true,
            failed: false,
            updated,
            confirmedCount,
            expectedCount,
            conflicts,
        };
    }

    if (!data.success || !allConfirmed) {
        const msg = `Confirmação incompleta para ${txid}: ${confirmedCount}/${expectedCount} cotas confirmadas.`;
        console.error(`❌ [Confirm Payment] ${msg}`, data);
        return {
            ok: false,
            conflict: false,
            failed: true,
            updated,
            confirmedCount,
            expectedCount,
            conflicts: [],
            errorMessage: msg,
        };
    }

    return {
        ok: true,
        conflict: false,
        failed: false,
        updated,
        confirmedCount,
        expectedCount,
        conflicts: [],
    };
}

function parseNumbersJsonCount(numbersJson: string | null | undefined): number {
    if (!numbersJson) return 0;
    try {
        const parsed = JSON.parse(numbersJson);
        return Array.isArray(parsed) ? parsed.length : 0;
    } catch {
        return 0;
    }
}

/**
 * Reconciliação ativa direta com a Efí + reparo de transações CONCLUIDA incompletas.
 * Usada por: /api/cron-cleanup, /api/pre-cleanup e /api/efi-recover.
 */
export async function reconcileEfiWithDatabase(
    supabase: SupabaseClient,
    efipay: any,
    options: {
        lookbackHours?: number;
        raffleId?: string;
        txid?: string;
        checkExpiringReservations?: boolean;
        checkAllActiveInDb?: boolean;
    } = {}
): Promise<ReconcileSummary> {
    const summary: ReconcileSummary = {
        checkedEfiConcluidas: 0,
        checkedActiveTxids: 0,
        checkedExpiringReservations: 0,
        confirmedCount: 0,
        recoveredCount: 0,
        conflictsCount: 0,
        errors: [],
        details: [],
    };

    const processedTxids = new Set<string>();
    const toEfiIso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const lookbackHours = options.lookbackHours ?? 2;
    const sinceIso = toEfiIso(Date.now() - lookbackHours * 60 * 60 * 1000);
    const nowIso = toEfiIso(Date.now());

    // 1. Se um txid específico foi pedido, checar direto na Efí primeiro
    if (options.txid) {
        processedTxids.add(options.txid);
        summary.checkedActiveTxids++;
        try {
            const charge = await efipay.pixDetailCharge({ txid: options.txid });
            if (charge?.status === 'CONCLUIDA') {
                const res = await confirmPaymentAtomic(supabase, options.txid, charge.pix?.[0]?.horario || null);
                summary.details.push({
                    txid: options.txid,
                    source: 'active_db',
                    status: res.ok ? 'CONFIRMED' : res.conflict ? 'CONFLICT' : 'FAILED',
                    confirmedCount: res.confirmedCount,
                    expectedCount: res.expectedCount,
                    conflicts: res.conflicts,
                });
                if (res.ok) summary.confirmedCount += res.updated || res.confirmedCount;
                if (res.conflict) summary.conflictsCount++;
                if (res.failed && res.errorMessage) summary.errors.push(res.errorMessage);
            }
        } catch (err: any) {
            summary.errors.push(`txid ${options.txid}: ${err?.message || err}`);
        }
        return summary;
    }

    // 2. Verificar reservas 'pending' com efi_txid prestes a expirar ou já vencidas (protege antes do expire_old_reservations)
    if (options.checkExpiringReservations) {
        const twoMinutesAheadIso = new Date(Date.now() + 2 * 60 * 1000).toISOString();
        const { data: expiringRows, error: expErr } = await supabase
            .from('reservations')
            .select('efi_txid')
            .eq('status', 'pending')
            .not('efi_txid', 'is', null)
            .lt('expires_at', twoMinutesAheadIso)
            .limit(50);

        if (expErr) {
            summary.errors.push(`expiring_query: ${expErr.message}`);
        } else if (expiringRows && expiringRows.length > 0) {
            const uniqueTxids = Array.from(new Set(expiringRows.map(r => r.efi_txid).filter(Boolean) as string[]));
            for (const txid of uniqueTxids) {
                if (processedTxids.has(txid)) continue;
                processedTxids.add(txid);
                summary.checkedExpiringReservations++;
                try {
                    const charge = await efipay.pixDetailCharge({ txid });
                    if (charge?.status === 'CONCLUIDA') {
                        const res = await confirmPaymentAtomic(supabase, txid, charge.pix?.[0]?.horario || null);
                        summary.details.push({
                            txid,
                            source: 'expiring_reservation',
                            status: res.ok ? 'CONFIRMED' : res.conflict ? 'CONFLICT' : 'FAILED',
                            confirmedCount: res.confirmedCount,
                            expectedCount: res.expectedCount,
                            conflicts: res.conflicts,
                        });
                        if (res.ok) summary.confirmedCount += res.updated || res.confirmedCount;
                        if (res.conflict) summary.conflictsCount++;
                        if (res.failed && res.errorMessage) summary.errors.push(res.errorMessage);
                    }
                } catch (err: any) {
                    summary.errors.push(`expiring ${txid}: ${err?.message || err}`);
                }
            }
        }
    }

    // 3. Reconciliação em lote direto na Efí: buscar cobranças CONCLUIDA recentes
    if (!options.raffleId) {
        try {
            let page = 0;
            const maxPages = 5;
            while (page < maxPages) {
                const listResp = await efipay.pixListCharges({
                    inicio: sinceIso,
                    fim: nowIso,
                    status: 'CONCLUIDA',
                    'paginacao.paginaAtual': page,
                    'paginacao.itensPorPagina': 100,
                });
                const cobs: any[] = listResp?.cobs || [];
                if (cobs.length === 0) break;

                const pageTxids = cobs.map(c => c.txid).filter(Boolean) as string[];
                summary.checkedEfiConcluidas += pageTxids.length;

                // Consultar no banco em lote quais dessas já estão confirmadas
                const { data: dbTxs } = await supabase
                    .from('efi_transactions')
                    .select('txid, status, numbers_json')
                    .in('txid', pageTxids);

                const dbTxMap = new Map((dbTxs || []).map(t => [t.txid, t]));

                // Para aquelas que estão no nosso banco (pertencem ao Top Sorte)
                const relevantTxids = pageTxids.filter(txid => dbTxMap.has(txid));
                if (relevantTxids.length > 0) {
                    const { data: paidRows } = await supabase
                        .from('reservations')
                        .select('efi_txid')
                        .in('efi_txid', relevantTxids)
                        .eq('status', 'paid');

                    const paidCountByTxid = new Map<string, number>();
                    for (const row of paidRows || []) {
                        if (row.efi_txid) {
                            paidCountByTxid.set(row.efi_txid, (paidCountByTxid.get(row.efi_txid) || 0) + 1);
                        }
                    }

                    for (const cob of cobs) {
                        const txid = cob.txid;
                        if (!txid || processedTxids.has(txid) || !dbTxMap.has(txid)) continue;

                        const dbTx = dbTxMap.get(txid)!;
                        const expected = parseNumbersJsonCount(dbTx.numbers_json);
                        const paidCount = paidCountByTxid.get(txid) || 0;

                        const needsConfirm =
                            dbTx.status !== 'CONCLUIDA' ||
                            (expected > 0 ? paidCount < expected : paidCount === 0);

                        if (needsConfirm) {
                            processedTxids.add(txid);
                            const paidAt = cob.pix?.[0]?.horario || null;
                            const res = await confirmPaymentAtomic(supabase, txid, paidAt);
                            summary.details.push({
                                txid,
                                source: 'efi_list',
                                status: res.ok ? 'CONFIRMED' : res.conflict ? 'CONFLICT' : 'FAILED',
                                confirmedCount: res.confirmedCount,
                                expectedCount: res.expectedCount,
                                conflicts: res.conflicts,
                            });
                            if (res.ok) summary.confirmedCount += res.updated || res.confirmedCount;
                            if (res.conflict) summary.conflictsCount++;
                            if (res.failed && res.errorMessage) summary.errors.push(res.errorMessage);
                        }
                    }
                }

                if (cobs.length < 100) break;
                page++;
            }
        } catch (err: any) {
            summary.errors.push(`pixListCharges: ${err?.message || err}`);
        }
    }

    // 4. Se for recuperação manual (ou filtrado por raffleId), checar transações ATIVA no banco diretamente na Efí
    if (options.checkAllActiveInDb || options.raffleId) {
        let activeQuery = supabase
            .from('efi_transactions')
            .select('txid')
            .eq('status', 'ATIVA')
            .order('created_at', { ascending: false })
            .limit(100);

        if (options.raffleId) {
            activeQuery = activeQuery.eq('raffle_id', options.raffleId);
        } else {
            activeQuery = activeQuery.gte('created_at', sinceIso);
        }

        const { data: activeTxs } = await activeQuery;
        for (const tx of activeTxs || []) {
            if (!tx.txid || processedTxids.has(tx.txid)) continue;
            processedTxids.add(tx.txid);
            summary.checkedActiveTxids++;
            try {
                const charge = await efipay.pixDetailCharge({ txid: tx.txid });
                if (charge?.status === 'CONCLUIDA') {
                    const res = await confirmPaymentAtomic(supabase, tx.txid, charge.pix?.[0]?.horario || null);
                    summary.details.push({
                        txid: tx.txid,
                        source: 'active_db',
                        status: res.ok ? 'CONFIRMED' : res.conflict ? 'CONFLICT' : 'FAILED',
                        confirmedCount: res.confirmedCount,
                        expectedCount: res.expectedCount,
                        conflicts: res.conflicts,
                    });
                    if (res.ok) summary.confirmedCount += res.updated || res.confirmedCount;
                    if (res.conflict) summary.conflictsCount++;
                    if (res.failed && res.errorMessage) summary.errors.push(res.errorMessage);
                }
            } catch (err: any) {
                summary.errors.push(`active ${tx.txid}: ${err?.message || err}`);
            }
        }
    }

    // 5. Varrer transações marcadas CONCLUIDA no banco mas com cotas faltando na grade
    let conclQuery = supabase
        .from('efi_transactions')
        .select('txid, numbers_json, paid_at')
        .eq('status', 'CONCLUIDA')
        .not('numbers_json', 'is', null)
        .order('created_at', { ascending: false })
        .limit(200);

    if (options.raffleId) {
        conclQuery = conclQuery.eq('raffle_id', options.raffleId);
    } else {
        conclQuery = conclQuery.gte('created_at', sinceIso);
    }

    const { data: conclTxs } = await conclQuery;
    if (conclTxs && conclTxs.length > 0) {
        const txids = conclTxs.map(t => t.txid);
        const { data: paidRows } = await supabase
            .from('reservations')
            .select('efi_txid')
            .in('efi_txid', txids)
            .eq('status', 'paid');

        const paidByTxid = new Map<string, number>();
        for (const row of paidRows || []) {
            if (row.efi_txid) {
                paidByTxid.set(row.efi_txid, (paidByTxid.get(row.efi_txid) || 0) + 1);
            }
        }

        for (const tx of conclTxs) {
            if (processedTxids.has(tx.txid)) continue;
            const expected = parseNumbersJsonCount(tx.numbers_json);
            const paidCount = paidByTxid.get(tx.txid) || 0;
            if (expected > 0 && paidCount < expected) {
                processedTxids.add(tx.txid);
                const res = await confirmPaymentAtomic(supabase, tx.txid, tx.paid_at);
                summary.details.push({
                    txid: tx.txid,
                    source: 'incomplete_concluida',
                    status: res.ok ? 'RECOVERED' : res.conflict ? 'CONFLICT' : 'FAILED',
                    confirmedCount: res.confirmedCount,
                    expectedCount: res.expectedCount,
                    conflicts: res.conflicts,
                });
                if (res.ok) summary.recoveredCount += res.updated || res.confirmedCount;
                if (res.conflict) summary.conflictsCount++;
                if (res.failed && res.errorMessage) summary.errors.push(res.errorMessage);
            }
        }
    }

    return summary;
}
