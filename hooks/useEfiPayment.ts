import { useState, useEffect, useRef } from 'react';

interface EfiPaymentStatus {
    txid: string;
    status: string;
    isPaid: boolean;
    isExpired: boolean;
    isConflict: boolean;
    conflicts?: string[];
    conflictMessage?: string;
    value: number;
}

interface UseEfiPaymentResult {
    status: EfiPaymentStatus | null;
    isLoading: boolean;
    error: string | null;
    stopPolling: () => void;
}

/**
 * Hook para monitorar status de pagamento Efi via polling.
 * Só marca isPaid=true quando o backend confirma que 100% das cotas foram gravadas no banco.
 */
export function useEfiPayment(txid: string | null, enabled: boolean = true): UseEfiPaymentResult {
    const [status, setStatus] = useState<EfiPaymentStatus | null>(null);
    const [isLoading, setIsLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const intervalRef = useRef<NodeJS.Timeout | null>(null);
    const [pollingEnabled, setPollingEnabled] = useState(enabled);

    useEffect(() => {
        setPollingEnabled(enabled);
    }, [enabled, txid]);

    const stopPolling = () => {
        setPollingEnabled(false);
        if (intervalRef.current) {
            clearInterval(intervalRef.current);
            intervalRef.current = null;
        }
    };

    useEffect(() => {
        if (!txid || !pollingEnabled) {
            return;
        }

        const checkStatus = async () => {
            try {
                setIsLoading(true);
                setError(null);

                const response = await fetch(`/api/efi-status?txid=${encodeURIComponent(txid)}`);
                const data = await response.json().catch(() => null);

                if (!response.ok) {
                    throw new Error(data?.error || 'Erro ao consultar status');
                }

                const isConflict = data?.status === 'CONFLICT' || data?.conflict === true;
                const isPaid = !isConflict && data?.status === 'CONCLUIDA' && data?.success !== false;
                const isExpired =
                    data?.status === 'REMOVIDA_PELO_USUARIO_RECEBEDOR' ||
                    data?.status === 'REMOVIDA_PELO_PSP';

                setStatus({
                    txid: data.txid,
                    status: data.status,
                    isPaid,
                    isExpired,
                    isConflict,
                    conflicts: data.conflicts,
                    conflictMessage: data.message,
                    value: data.value || 0,
                });

                if (isPaid || isExpired || isConflict) {
                    stopPolling();
                }

                setIsLoading(false);
            } catch (err: any) {
                console.error('❌ [useEfiPayment] Erro:', err);
                setError(err.message);
                setIsLoading(false);
            }
        };

        checkStatus();
        intervalRef.current = setInterval(checkStatus, 3000);

        return () => {
            if (intervalRef.current) {
                clearInterval(intervalRef.current);
            }
        };
    }, [txid, pollingEnabled]);

    return {
        status,
        isLoading,
        error,
        stopPolling,
    };
}
