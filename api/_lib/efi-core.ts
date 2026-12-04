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

export interface VerifyReleaseResult {
    outcome: 'paid' | 'released' | 'still_active' | 'error';
    finalStatus?: string;
    confirmedCount?: number;
    releasedCount?: number;
    conflict?: boolean;
    error?: string;
}

export interface BackgroundSyncSummary {
    expiredTempCount: number;
    checkedExpiredPix: number;
    confirmedCount: number;
    releasedCount: number;
    recoveredCount: number;
    checkedEfiConcluidas: number;
    conflictsCount: number;
    errors: string[];
}

const inFlightTxidResolutions = new Map<string, Promise<VerifyReleaseResult>>();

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
 * Cancela/remove cobrança na Efí caso o banco não consiga travar/vincular as cotas
 * ou antes de liberar uma reserva expirada/cancelada.
 */
export async function cancelEfiChargeSafely(efipay: any, txid: string, retries: number = 2): Promise<boolean> {
    for (let attempt = 0; attempt < retries; attempt++) {
        try {
            await efipay.pixUpdateCharge(
                { txid },
                { status: 'REMOVIDA_PELO_USUARIO_RECEBEDOR' }
            );
            console.log(`🧹 [EFI Rollback] Cobrança ${txid} removida na Efí com sucesso.`);
            return true;
        } catch (err: any) {
            console.error(`❌ [EFI Rollback] Tentativa ${attempt + 1}/${retries} falhou ao remover ${txid}:`, err?.message || err);
            if (attempt + 1 < retries) {
                await new Promise(resolve => setTimeout(resolve, 200));
            }
        }
    }
    return false;
}

function isEfiNotFoundError(err: any): boolean {
    const status = err?.status ?? err?.response?.status ?? err?.statusCode;
    const nome = String(err?.nome || err?.error || err?.response?.data?.nome || '').toLowerCase();
    return status === 404 || nome === 'cobranca_nao_encontrada';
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

/**
 * Verifica um txid diretamente na Efí ANTES de liberar qualquer número na grade:
 * 1) Se já estiver CONCLUIDA na Efí (ou no banco) -> confirma como pago atomicamente e NÃO libera.
 * 2) Se ainda estiver ATIVA na Efí -> remove a cobrança na Efí e RE-CONSULTA pixDetailCharge
 *    para garantir que nenhum pagamento foi liquidado no mesmo milissegundo.
 * 3) Somente após confirmar REMOVIDA_* (ou 404 inexistente), chama release_verified_expired_pix.
 */
export async function verifyAndReleasePixTxid(
    supabase: SupabaseClient,
    efipay: any,
    txid: string,
    options: { allowUnexpired?: boolean; deleteRow?: boolean } = {}
): Promise<VerifyReleaseResult> {
    const cleanTxid = String(txid || '').trim();
    if (!cleanTxid) {
        return { outcome: 'error', error: 'txid inválido' };
    }

    const flightKey = `${cleanTxid}:${options.deleteRow ? 'del' : 'cancel'}:${options.allowUnexpired ? 'force' : 'exp'}`;
    const existingFlight = inFlightTxidResolutions.get(flightKey);
    if (existingFlight) {
        return existingFlight;
    }

    const promise = (async (): Promise<VerifyReleaseResult> => {
        try {
            // 1. Checar se o banco já registrou CONCLUIDA
            const { data: txRow } = await supabase
                .from('efi_transactions')
                .select('txid, status')
                .eq('txid', cleanTxid)
                .maybeSingle();

            if (txRow?.status === 'INCONSISTENTE') {
                return {
                    outcome: 'still_active',
                    finalStatus: 'INCONSISTENTE',
                    conflict: true,
                };
            }

            if (txRow?.status === 'CONCLUIDA') {
                const res = await confirmPaymentAtomic(supabase, cleanTxid);
                if (res.failed) {
                    return { outcome: 'error', error: res.errorMessage };
                }
                return {
                    outcome: 'paid',
                    finalStatus: 'CONCLUIDA',
                    confirmedCount: res.updated || res.confirmedCount,
                    conflict: res.conflict,
                };
            }

            // 2. Consultar status oficial na Efí
            let detail: any;
            try {
                detail = await efipay.pixDetailCharge({ txid: cleanTxid });
            } catch (err: any) {
                if (!isEfiNotFoundError(err)) {
                    return { outcome: 'error', error: `Erro ao consultar Efí (${cleanTxid}): ${err?.message || err}` };
                }
                // Cobrança não existe mais na Efí e não estava CONCLUIDA no banco -> pode liberar com segurança
                const { data: relData, error: relErr } = await supabase.rpc('release_verified_expired_pix', {
                    p_txid: cleanTxid,
                    p_delete: Boolean(options.deleteRow),
                });
                if (relErr) {
                    return { outcome: 'error', error: relErr.message };
                }
                return {
                    outcome: 'released',
                    finalStatus: 'NOT_FOUND',
                    releasedCount: Number(relData?.released ?? 0),
                };
            }

            if (detail?.status === 'CONCLUIDA') {
                const res = await confirmPaymentAtomic(supabase, cleanTxid, detail.pix?.[0]?.horario || null);
                if (res.failed) {
                    return { outcome: 'error', error: res.errorMessage };
                }
                return {
                    outcome: 'paid',
                    finalStatus: 'CONCLUIDA',
                    confirmedCount: res.updated || res.confirmedCount,
                    conflict: res.conflict,
                };
            }

            let finalStatus = String(detail?.status || '');

            // 3. Se ainda está ATIVA na Efí, só cancelar se já expirou no banco (ou allowUnexpired = true)
            if (finalStatus === 'ATIVA') {
                if (!options.allowUnexpired) {
                    const { data: rows } = await supabase
                        .from('reservations')
                        .select('expires_at')
                        .eq('efi_txid', cleanTxid)
                        .eq('status', 'pending');

                    const nowMs = Date.now();
                    const stillValid = (rows || []).some(
                        (r: any) => !r.expires_at || new Date(r.expires_at).getTime() > nowMs
                    );
                    if (stillValid) {
                        return { outcome: 'still_active', finalStatus: 'ATIVA' };
                    }
                }

                await cancelEfiChargeSafely(efipay, cleanTxid);

                // Re-consulta obrigatória após cancelar na Efí para eliminar corrida de milissegundos
                try {
                    detail = await efipay.pixDetailCharge({ txid: cleanTxid });
                } catch (reErr: any) {
                    return { outcome: 'error', error: `Falha na re-checagem Efí (${cleanTxid}): ${reErr?.message || reErr}` };
                }

                if (detail?.status === 'CONCLUIDA') {
                    const res = await confirmPaymentAtomic(supabase, cleanTxid, detail.pix?.[0]?.horario || null);
                    if (res.failed) {
                        return { outcome: 'error', error: res.errorMessage };
                    }
                    return {
                        outcome: 'paid',
                        finalStatus: 'CONCLUIDA',
                        confirmedCount: res.updated || res.confirmedCount,
                        conflict: res.conflict,
                    };
                }

                finalStatus = String(detail?.status || '');
                if (finalStatus === 'ATIVA') {
                    return { outcome: 'still_active', finalStatus: 'ATIVA' };
                }
            }

            // 4. Somente após confirmação de status não pagável na Efí (REMOVIDA_*)
            await supabase
                .from('efi_transactions')
                .update({
                    status: finalStatus || 'REMOVIDA_PELO_USUARIO_RECEBEDOR',
                    updated_at: new Date().toISOString(),
                })
                .eq('txid', cleanTxid)
                .neq('status', 'CONCLUIDA');

            const { data: relData, error: relErr } = await supabase.rpc('release_verified_expired_pix', {
                p_txid: cleanTxid,
                p_delete: Boolean(options.deleteRow),
            });

            if (relErr) {
                return { outcome: 'error', error: relErr.message };
            }

            if (relData?.reason === 'already_concluida') {
                const res = await confirmPaymentAtomic(supabase, cleanTxid);
                return {
                    outcome: 'paid',
                    finalStatus: 'CONCLUIDA',
                    confirmedCount: res.updated || res.confirmedCount,
                    conflict: res.conflict,
                };
            }

            return {
                outcome: 'released',
                finalStatus,
                releasedCount: Number(relData?.released ?? 0),
            };
        } finally {
            inFlightTxidResolutions.delete(flightKey);
        }
    })();

    inFlightTxidResolutions.set(flightKey, promise);
    return promise;
}

/**
 * Busca reservas pending com efi_txid já expiradas (expires_at <= NOW()) e executa
 * verificação + cancelamento na Efí antes de liberar na grade.
 */
export async function resolveExpiredPendingPix(
    supabase: SupabaseClient,
    efipay: any,
    options: { txid?: string; limit?: number } = {}
): Promise<{
    checked: number;
    confirmedCount: number;
    releasedCount: number;
    conflictsCount: number;
    errors: string[];
}> {
    const out = {
        checked: 0,
        confirmedCount: 0,
        releasedCount: 0,
        conflictsCount: 0,
        errors: [] as string[],
    };

    const nowIso = new Date().toISOString();
    let query = supabase
        .from('reservations')
        .select('efi_txid')
        .eq('status', 'pending')
        .not('efi_txid', 'is', null)
        .lt('expires_at', nowIso)
        .limit(options.limit ?? 30);

    if (options.txid) {
        query = query.eq('efi_txid', options.txid);
    }

    const { data: rows, error } = await query;
    if (error) {
        out.errors.push(`expired_pix_query: ${error.message}`);
        return out;
    }

    const txids = Array.from(new Set((rows || []).map((r: any) => r.efi_txid).filter(Boolean) as string[]));
    for (const txid of txids) {
        out.checked++;
        const res = await verifyAndReleasePixTxid(supabase, efipay, txid);
        if (res.outcome === 'paid') {
            out.confirmedCount += res.confirmedCount || 0;
            if (res.conflict) out.conflictsCount++;
        } else if (res.outcome === 'released') {
            out.releasedCount += res.releasedCount || 0;
        } else if (res.outcome === 'error' && res.error) {
            out.errors.push(res.error);
        }
    }

    return out;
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

function extractRpcInt(data: unknown): number {
    if (typeof data === 'number') return data;
    if (Array.isArray(data) && data.length > 0) {
        const first = data[0] as Record<string, unknown>;
        return Number(first?.expired_count ?? first?.deleted_count ?? 0);
    }
    return 0;
}

/**
 * Rotina automática de segundo plano (chamada por /api/pre-cleanup e /api/cron-cleanup):
 * 1. Expira seleções temporárias sem PIX (efi_txid IS NULL).
 * 2. Verifica/cancela na Efí reservas PIX expiradas antes de liberar na grade.
 * 3. Garante que qualquer cobrança CONCLUIDA na Efí (mesmo se webhook falhou) seja confirmada.
 */
export async function runAutomatedBackgroundSync(
    supabase: SupabaseClient,
    efipay: any,
    options: {
        lookbackHours?: number;
        skipEfiListIfIdle?: boolean;
        onlyExpiredForTxid?: string;
    } = {}
): Promise<BackgroundSyncSummary> {
    const summary: BackgroundSyncSummary = {
        expiredTempCount: 0,
        checkedExpiredPix: 0,
        confirmedCount: 0,
        releasedCount: 0,
        recoveredCount: 0,
        checkedEfiConcluidas: 0,
        conflictsCount: 0,
        errors: [],
    };

    // 1. Limpar seleções temporárias sem PIX (efi_txid IS NULL)
    const { data: expData, error: expErr } = await supabase.rpc('expire_old_reservations');
    if (expErr) {
        summary.errors.push(`expire_old_reservations: ${expErr.message}`);
    } else {
        summary.expiredTempCount = extractRpcInt(expData);
    }

    // 2. Verificar/cancelar na Efí reservas com efi_txid expiradas antes de liberar
    const expPix = await resolveExpiredPendingPix(supabase, efipay, {
        txid: options.onlyExpiredForTxid,
    });
    summary.checkedExpiredPix = expPix.checked;
    summary.confirmedCount += expPix.confirmedCount;
    summary.releasedCount += expPix.releasedCount;
    summary.conflictsCount += expPix.conflictsCount;
    summary.errors.push(...expPix.errors);

    if (options.onlyExpiredForTxid) {
        return summary;
    }

    const toEfiIso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const lookbackHours = options.lookbackHours ?? 2;
    const sinceIso = toEfiIso(Date.now() - lookbackHours * 60 * 60 * 1000);
    const nowIso = toEfiIso(Date.now());
    const processedTxids = new Set<string>();

    // Se skipEfiListIfIdle=true (ex: pre-cleanup frequente), só consulta pixListCharges se houver ATIVA recente
    let shouldCheckEfiList = !options.skipEfiListIfIdle;
    if (options.skipEfiListIfIdle) {
        const { data: activeTxs } = await supabase
            .from('efi_transactions')
            .select('txid')
            .eq('status', 'ATIVA')
            .gte('created_at', sinceIso)
            .limit(1);
        shouldCheckEfiList = Boolean(activeTxs && activeTxs.length > 0);
    }

    // 3. Confirmar automaticamente cobranças CONCLUIDA na Efí cujo webhook não chegou
    if (shouldCheckEfiList) {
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

                const { data: dbTxs } = await supabase
                    .from('efi_transactions')
                    .select('txid, status, numbers_json')
                    .in('txid', pageTxids);

                const dbTxMap = new Map((dbTxs || []).map(t => [t.txid, t]));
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

    // 4. Garantir consistência de transações CONCLUIDA com cotas faltando na grade
    const { data: conclTxs } = await supabase
        .from('efi_transactions')
        .select('txid, numbers_json, paid_at')
        .eq('status', 'CONCLUIDA')
        .not('numbers_json', 'is', null)
        .gte('created_at', sinceIso)
        .order('created_at', { ascending: false })
        .limit(100);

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
                if (res.ok) summary.recoveredCount += res.updated || res.confirmedCount;
                if (res.conflict) summary.conflictsCount++;
                if (res.failed && res.errorMessage) summary.errors.push(res.errorMessage);
            }
        }
    }

    return summary;
}
