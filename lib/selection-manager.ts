import { supabase } from './supabase';

/**
 * Gerencia seleções temporárias de números (antes de confirmar compra)
 * Cria reservas com status 'pending' que aparecem como AMARELO para outros usuários.
 * Todas as mutações passam por RPCs atômicas SECURITY DEFINER no banco.
 */

export function getOrCreateSessionId(): string {
    let sessionId = sessionStorage.getItem('raffle_session_id');

    if (!sessionId) {
        sessionId = `session_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
        sessionStorage.setItem('raffle_session_id', sessionId);
    }

    return sessionId;
}

/**
 * Cria uma reserva temporária quando usuário seleciona um número.
 * Usa RPC atômica reserve_number_atomic() com SELECT FOR UPDATE SKIP LOCKED.
 */
export async function createTemporarySelection(
    raffleId: string,
    number: string,
    sessionId: string,
    timeoutMinutes: number = 3
): Promise<{ success: boolean; reason?: string; message?: string }> {
    try {
        const { data, error } = await supabase.rpc('reserve_number_atomic', {
            p_raffle_id: raffleId,
            p_number: number,
            p_session_id: sessionId,
            p_expires_minutes: timeoutMinutes,
        });

        if (error) {
            console.error('❌ [Selection] Erro na RPC reserve_number_atomic:', error);
            return { success: false, reason: 'error', message: error.message };
        }

        return data as { success: boolean; reason: string; message: string };
    } catch (error) {
        console.error('❌ [Selection] Exceção:', error);
        return { success: false, reason: 'error', message: 'Erro inesperado ao reservar número.' };
    }
}

/**
 * Remove uma seleção temporária sem PIX quando usuário desseleciona um número.
 */
export async function removeTemporarySelection(
    raffleId: string,
    number: string,
    sessionId: string
): Promise<boolean> {
    try {
        const { error } = await supabase.rpc('release_session_number', {
            p_raffle_id: raffleId,
            p_number: number,
            p_session_id: sessionId,
        });

        if (error) {
            console.error('❌ [Delete] Erro na RPC release_session_number:', error);
            return false;
        }

        return true;
    } catch (error) {
        console.error('❌ [Delete] Exceção ao remover:', error);
        return false;
    }
}

/**
 * Remove TODAS as seleções temporárias desta sessão sem PIX gerado.
 */
export async function cleanupSessionSelections(
    raffleId: string,
    sessionId: string
): Promise<boolean> {
    try {
        const { error } = await supabase.rpc('release_session_selections', {
            p_raffle_id: raffleId,
            p_session_id: sessionId,
        });

        if (error) {
            console.error('❌ [Cleanup] Erro na RPC release_session_selections:', error);
            return false;
        }

        return true;
    } catch (error) {
        console.error('❌ [Cleanup] Exceção em cleanupSessionSelections:', error);
        return false;
    }
}
