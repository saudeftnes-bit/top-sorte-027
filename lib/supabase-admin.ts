import { supabase as supabaseClient } from './supabase';
export const supabase = supabaseClient;
import type { Raffle, Reservation, WinnerPhoto, RaffleAnalytics } from '../types/database';

function getAdminToken(): string | null {
    try {
        const raw = localStorage.getItem('admin_session');
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed?.token || !parsed?.expires || parsed.expires <= Date.now()) {
            return null;
        }
        return parsed.token;
    } catch {
        return null;
    }
}

async function callAdminAction<T = any>(action: string, payload: Record<string, any>): Promise<{ ok: boolean; data?: T; error?: string }> {
    const token = getAdminToken();
    if (!token) {
        return { ok: false, error: 'Sessão administrativa expirada. Faça login novamente no painel Admin.' };
    }

    try {
        const res = await fetch('/api/admin-actions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ action, payload }),
        });

        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
            return { ok: false, error: body?.error || `Erro HTTP ${res.status}` };
        }
        return { ok: true, data: body?.data ?? body };
    } catch (err: any) {
        return { ok: false, error: err?.message || 'Erro de conexão com o servidor.' };
    }
}

// ==================== RAFFLE OPERATIONS ====================

export async function getActiveRaffle(): Promise<Raffle | null> {
    const { data, error } = await supabase
        .from('raffles')
        .select('*')
        .eq('status', 'active')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

    if (error) {
        console.error('Error fetching active raffle:', error);
        return null;
    }

    return data;
}

export async function getRaffleById(id: string): Promise<Raffle | null> {
    const { data, error } = await supabase
        .from('raffles')
        .select('*')
        .eq('id', id)
        .single();

    if (error) {
        console.error('Error fetching raffle by id:', error);
        try {
            const cached = localStorage.getItem(`admin_cache_raffle_${id}`);
            if (cached) {
                return JSON.parse(cached);
            }
        } catch {
            // Ignore
        }
        return null;
    }

    try {
        if (data) localStorage.setItem(`admin_cache_raffle_${id}`, JSON.stringify(data));
    } catch {
        // Ignore
    }

    return data;
}

export async function getPublicRaffles(): Promise<Raffle[]> {
    const { data, error } = await supabase
        .from('raffles')
        .select('*')
        .in('status', ['active', 'finished'])
        .order('created_at', { ascending: false })
        .limit(20);

    if (error) {
        console.error('Error fetching public raffles:', error);
        throw error;
    }

    const all = data || [];
    const active = all.filter(r => r.status === 'active');
    const finished = all.filter(r => r.status === 'finished').slice(0, 6);
    return [...active, ...finished];
}

export async function getAllRaffles(): Promise<Raffle[]> {
    const { data, error } = await supabase
        .from('raffles')
        .select('*')
        .order('created_at', { ascending: false });

    if (error) {
        console.error('Error fetching all raffles:', error);
        try {
            const cached = localStorage.getItem('admin_cache_all_raffles');
            if (cached) {
                return JSON.parse(cached);
            }
        } catch {
            // Ignore
        }
        return [];
    }

    try {
        if (data) localStorage.setItem('admin_cache_all_raffles', JSON.stringify(data));
    } catch {
        // Ignore
    }

    return data || [];
}

export async function updateRaffle(id: string, updates: Partial<Raffle>): Promise<boolean> {
    const result = await callAdminAction('updateRaffle', { id, updates });
    if (!result.ok) {
        console.error('❌ [Admin] Erro ao atualizar sorteio:', result.error);
        return false;
    }
    return true;
}

export async function deleteRaffle(id: string): Promise<boolean> {
    const result = await callAdminAction('deleteRaffle', { id });
    if (!result.ok) {
        console.error('❌ [Admin] Erro ao deletar sorteio:', result.error);
        return false;
    }
    return true;
}

export async function resetRaffleNumbers(raffleId: string): Promise<number> {
    const result = await callAdminAction<{ deletedCount?: number }>('resetRaffleNumbers', { raffleId });
    if (!result.ok) {
        console.error('❌ [Admin] Erro ao zerar números:', result.error);
        return -1;
    }
    return Number((result.data as any)?.deletedCount ?? 0);
}

export async function createRaffle(raffle: Omit<Raffle, 'id' | 'created_at' | 'updated_at'>): Promise<Raffle | null> {
    const result = await callAdminAction<Raffle>('createRaffle', { raffle });
    if (!result.ok || !result.data) {
        console.error('❌ [Admin] Erro ao criar sorteio:', result.error);
        return null;
    }
    return result.data;
}

// ==================== RESERVATION OPERATIONS ====================

export interface PublicReservation {
    id: string;
    raffle_id: string;
    number: string;
    buyer_name: string;
    status: 'pending' | 'paid' | 'cancelled';
    efi_txid?: string;
    expires_at?: string;
    created_at: string;
}

/**
 * Busca 100% das reservas públicas de uma rifa usando paginação por cursor (id ASC),
 * garantindo que novas inserções concorrentes nunca desloquem páginas nem percam registros.
 * Nunca utiliza fallback de cache local para não exibir dados desatualizados na grade.
 */
export async function getPublicReservationsByRaffle(raffleId: string): Promise<PublicReservation[]> {
    const PAGE_SIZE = 1000;
    const allRows: PublicReservation[] = [];
    let lastId: string | null = null;

    while (true) {
        let query = supabase
            .from('reservations')
            .select('id, raffle_id, number, buyer_name, status, efi_txid, expires_at, created_at')
            .eq('raffle_id', raffleId)
            .order('id', { ascending: true })
            .limit(PAGE_SIZE);

        if (lastId) {
            query = query.gt('id', lastId);
        }

        const { data, error } = await query;
        if (error) {
            throw error;
        }

        const page = (data || []) as PublicReservation[];
        allRows.push(...page);

        if (page.length < PAGE_SIZE) {
            break;
        }
        lastId = page[page.length - 1].id;
    }

    return allRows;
}

export async function getReservationsByRaffle(raffleId: string): Promise<Reservation[]> {
    const PAGE_SIZE = 1000;
    const allRows: Reservation[] = [];
    let lastId: string | null = null;

    try {
        while (true) {
            let query = supabase
                .from('reservations')
                .select('*')
                .eq('raffle_id', raffleId)
                .order('id', { ascending: true })
                .limit(PAGE_SIZE);

            if (lastId) {
                query = query.gt('id', lastId);
            }

            const { data, error } = await query;
            if (error) throw error;

            const page = (data || []) as Reservation[];
            allRows.push(...page);

            if (page.length < PAGE_SIZE) {
                break;
            }
            lastId = page[page.length - 1].id;
        }

        allRows.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

        try {
            localStorage.setItem(`admin_cache_reservations_${raffleId}`, JSON.stringify(allRows));
        } catch {
            // Ignore
        }

        return allRows;
    } catch (error) {
        console.error('Error fetching reservations:', error);
        try {
            const cached = localStorage.getItem(`admin_cache_reservations_${raffleId}`);
            if (cached) {
                return JSON.parse(cached);
            }
        } catch {
            // Ignore
        }
        return [];
    }
}

export async function updateReservationStatus(id: string, status: 'pending' | 'paid' | 'cancelled'): Promise<boolean> {
    const result = await callAdminAction('updateReservationStatus', { id, status });
    if (!result.ok) {
        console.error('Error updating reservation status:', result.error);
        return false;
    }
    return true;
}

export async function confirmManualPayment(id: string, amount: number): Promise<boolean> {
    const result = await callAdminAction('confirmManualPayment', { id, amount });
    if (!result.ok) {
        console.error('Error confirming manual payment:', result.error);
        return false;
    }
    return true;
}

export async function reactivateReservation(id: string, timeoutMinutes: number = 5): Promise<boolean> {
    const result = await callAdminAction('reactivateReservation', { id, timeoutMinutes });
    if (!result.ok) {
        console.error('Error reactivating reservation:', result.error);
        return false;
    }
    return true;
}

export async function deleteReservation(id: string): Promise<boolean> {
    return deleteReservations([id]);
}

export async function deleteReservations(ids: string[]): Promise<boolean> {
    if (!ids || ids.length === 0) return true;
    const result = await callAdminAction('deleteReservations', { ids });
    if (!result.ok) {
        console.error('Error deleting reservations:', result.error);
        return false;
    }
    return true;
}

export async function getPaymentConflicts(raffleId?: string): Promise<any[]> {
    const result = await callAdminAction<any[]>('getPaymentConflicts', { raffleId });
    return result.ok && Array.isArray(result.data) ? result.data : [];
}

// ==================== WINNER PHOTOS OPERATIONS ====================

export async function getWinnerPhotos(): Promise<WinnerPhoto[]> {
    const { data, error } = await supabase
        .from('winner_photos')
        .select('*')
        .order('display_order', { ascending: true });

    if (error) {
        console.error('Error fetching winner photos:', error);
        return [];
    }

    return data || [];
}

export async function addWinnerPhoto(photo: Omit<WinnerPhoto, 'id' | 'created_at'>): Promise<WinnerPhoto | null> {
    const result = await callAdminAction<WinnerPhoto>('addWinnerPhoto', { photo });
    if (!result.ok || !result.data) {
        console.error('Error adding winner photo:', result.error);
        return null;
    }
    return result.data;
}

export async function deleteWinnerPhoto(id: string): Promise<boolean> {
    const result = await callAdminAction('deleteWinnerPhoto', { id });
    if (!result.ok) {
        console.error('Error deleting winner photo:', result.error);
        return false;
    }
    return true;
}

// ==================== ANALYTICS ====================

export async function getRaffleAnalytics(raffleId: string): Promise<RaffleAnalytics> {
    const reservations = await getReservationsByRaffle(raffleId);

    const raffleData = await supabase.from('raffles').select('total_numbers, price_per_number').eq('id', raffleId).single();
    const totalPossible = raffleData.data?.total_numbers || 100;
    const pricePerNumber = raffleData.data?.price_per_number || 0;

    const paidReservations = reservations.filter(r => r.status === 'paid');
    const pendingReservations = reservations.filter(r => r.status === 'pending');

    const totalRevenue = paidReservations.reduce((sum, r) => {
        const amount = (r.payment_amount && r.payment_amount > 0)
            ? r.payment_amount
            : pricePerNumber;
        return sum + amount;
    }, 0);
    const numbersSold = paidReservations.length;
    const numbersPending = pendingReservations.length;
    const numbersAvailable = totalPossible - numbersSold - numbersPending;

    const uniqueBuyers = new Set(paidReservations.map(r => r.buyer_phone || r.buyer_email)).size;

    return {
        totalRevenue,
        numbersSold,
        numbersPending,
        numbersAvailable,
        totalBuyers: uniqueBuyers,
    };
}

// ==================== REAL-TIME SUBSCRIPTIONS ====================

export function subscribeToReservations(raffleId: string, callback: (payload: any) => void) {
    const normalizedRaffleId = raffleId.toLowerCase();
    const channelName = `reservations_realtime_${normalizedRaffleId}`;

    return supabase
        .channel(channelName)
        .on(
            'postgres_changes',
            {
                event: '*',
                schema: 'public',
                table: 'reservations',
            },
            (payload) => {
                const newId = (payload.new as any)?.raffle_id;
                const oldId = (payload.old as any)?.raffle_id;
                const payloadRaffleId = (newId || oldId || '').toString().toLowerCase();

                if (payloadRaffleId === normalizedRaffleId) {
                    callback(payload);
                }
            }
        )
        .subscribe();
}

export async function createManualReservation(
    raffleId: string,
    buyerName: string,
    buyerPhone: string,
    numbers: string[],
    status: 'paid' | 'pending' = 'paid',
    buyerEmail?: string,
    paymentAmount: number = 0
): Promise<{ success: boolean; message: string }> {
    const result = await callAdminAction('createManualReservation', {
        raffleId,
        buyerName,
        buyerPhone,
        numbers,
        status,
        buyerEmail,
        paymentAmount,
    });

    if (!result.ok) {
        return { success: false, message: result.error || 'Erro ao criar reserva manual.' };
    }
    return { success: true, message: 'Reserva manual criada com sucesso!' };
}

// ==================== SYSTEM SETTINGS ====================

export async function checkMaintenanceMode(): Promise<{ isMaintenance: boolean; message: string }> {
    try {
        const { data, error } = await supabase
            .from('system_settings')
            .select('key, value')
            .in('key', ['maintenance_mode', 'maintenance_message']);

        if (error) throw error;

        const mode = data?.find(s => s.key === 'maintenance_mode')?.value === 'true';
        const msg = data?.find(s => s.key === 'maintenance_message')?.value || 'O sistema está em manutenção ou instável no momento. Por favor, recarregue a página em alguns instantes.';

        return { isMaintenance: mode, message: msg };
    } catch (error) {
        console.error('⚠️ Detectada falha de conexão ou quota:', error);
        return {
            isMaintenance: true,
            message: 'O servidor sofreu uma limitação de quota ou instabilidade provisória. Por favor, aguarde alguns instantes enquanto nossa equipe normaliza o sistema!',
        };
    }
}

export async function setMaintenanceMode(
    isMaintenance: boolean,
    message: string = 'O sistema está em manutenção ou instável no momento. Por favor, recarregue a página em alguns instantes.'
): Promise<boolean> {
    const result = await callAdminAction('setMaintenanceMode', { isMaintenance, message });
    return result.ok;
}
