import React, { useState, useEffect } from 'react';
import ConfirmModal from '../ConfirmModal';
import { getReservationsByRaffle, updateReservationStatus, getRaffleById, deleteReservations, reconcileRaffleEfiPayments, getPaymentConflicts } from '../../lib/supabase-admin';
import { subscribeToReservations } from '../../lib/supabase-admin';
import type { Reservation, Raffle } from '../../types/database';

interface PaymentManagerProps {
    raffleId: string;
    raffle?: Raffle;
    onBack: () => void;
    onDataChanged?: () => void;
}

const PaymentManager: React.FC<PaymentManagerProps> = ({ raffleId, raffle: initialRaffle, onBack, onDataChanged }) => {
    const [reservations, setReservations] = useState<Reservation[]>([]);
    const [activeRaffle, setActiveRaffle] = useState<Raffle | null>(initialRaffle || null);
    const [filter, setFilter] = useState<'all' | 'pending' | 'paid'>('all');
    const [isLoading, setIsLoading] = useState(true);
    const [displayLimit, setDisplayLimit] = useState(50);

    // Modal state
    const [showConfirmPaymentModal, setShowConfirmPaymentModal] = useState(false);
    const [showCancelModal, setShowCancelModal] = useState(false);
    const [showDeleteModal, setShowDeleteModal] = useState(false);
    const [pendingActionIds, setPendingActionIds] = useState<string[]>([]);
    const [pendingActionNumbers, setPendingActionNumbers] = useState<string[]>([]);
    const [pendingActionBuyer, setPendingActionBuyer] = useState<string>('');
    const [showSuccessModal, setShowSuccessModal] = useState(false);
    const [successMessage, setSuccessMessage] = useState('');
    const [showErrorModal, setShowErrorModal] = useState(false);
    const [errorMessage, setErrorMessage] = useState('');
    const [isReconciling, setIsReconciling] = useState(false);
    const [conflicts, setConflicts] = useState<any[]>([]);

    useEffect(() => {
        loadData();

        // Subscribe to real-time updates
        const subscription = subscribeToReservations(raffleId, (payload) => {
            console.log('Real-time update:', payload);
            loadData();
        });

        return () => {
            subscription.unsubscribe();
        };
    }, [raffleId]);

    const loadData = async () => {
        const [reservationsData, raffleData, conflictsData] = await Promise.all([
            getReservationsByRaffle(raffleId),
            initialRaffle ? Promise.resolve(initialRaffle) : getRaffleById(raffleId),
            getPaymentConflicts(raffleId)
        ]);
        setReservations(reservationsData);
        if (raffleData) setActiveRaffle(raffleData);
        setConflicts((conflictsData || []).filter((c: any) => !c.resolved));
        setIsLoading(false);
    };

    const handleReconcileEfi = async () => {
        setIsReconciling(true);
        const result = await reconcileRaffleEfiPayments(raffleId);
        setIsReconciling(false);

        if (!result.ok) {
            setErrorMessage(result.error || 'Erro ao reconciliar pagamentos na Efí.');
            setShowErrorModal(true);
            return;
        }

        await loadData();
        onDataChanged?.();
        setSuccessMessage(
            `Reconciliação com a Efí concluída!\n\n✅ Confirmados agora: ${result.confirmedCount || 0}\n🔧 Recuperados: ${result.recoveredCount || 0}\n🚨 Conflitos detectados: ${result.conflictsCount || 0}`
        );
        setShowSuccessModal(true);
    };

    const handleConfirmPayment = async (ids: string[]) => {
        setPendingActionIds(ids);
        setShowConfirmPaymentModal(true);
    };

    const confirmPayment = async () => {
        if (!pendingActionIds || pendingActionIds.length === 0) return;

        let allSuccess = true;
        for (const id of pendingActionIds) {
            const success = await updateReservationStatus(id, 'paid');
            if (!success) allSuccess = false;
        }

        setShowConfirmPaymentModal(false);
        setPendingActionIds([]);

        if (allSuccess) {
            await loadData();
            setSuccessMessage('Pagamento(s) confirmado(s) com sucesso! ✅');
            setShowSuccessModal(true);
            onDataChanged?.();
        } else {
            setErrorMessage('Ocorreu um erro ao confirmar alguns pagamentos. Verifique a lista.');
            setShowErrorModal(true);
        }
    };

    const handleCancelReservation = async (ids: string[]) => {
        setPendingActionIds(ids);
        setShowCancelModal(true);
    };

    const confirmCancelReservation = async () => {
        if (!pendingActionIds || pendingActionIds.length === 0) return;

        let allSuccess = true;
        for (const id of pendingActionIds) {
            const success = await updateReservationStatus(id, 'cancelled');
            if (!success) allSuccess = false;
        }

        setShowCancelModal(false);
        setPendingActionIds([]);

        if (allSuccess) {
            await loadData();
            setSuccessMessage('Reserva(s) cancelada(s) com sucesso!');
            setShowSuccessModal(true);
            onDataChanged?.();
        } else {
            setErrorMessage('Ocorreu um erro ao cancelar algumas reservas.');
            setShowErrorModal(true);
        }
    };

    const handleDeleteReservation = (ids: string[], numbers: string[], buyerName: string) => {
        setPendingActionIds(ids);
        setPendingActionNumbers(numbers);
        setPendingActionBuyer(buyerName);
        setShowDeleteModal(true);
    };

    const confirmDeleteReservation = async () => {
        if (!pendingActionIds || pendingActionIds.length === 0) return;

        const success = await deleteReservations(pendingActionIds);

        setShowDeleteModal(false);
        const freedCount = pendingActionNumbers.length;
        setPendingActionIds([]);
        setPendingActionNumbers([]);
        setPendingActionBuyer('');

        if (success) {
            await loadData();
            setSuccessMessage(`${freedCount} cota(s) excluída(s) e liberada(s) com sucesso na grade! 🟢`);
            setShowSuccessModal(true);
            onDataChanged?.();
        } else {
            setErrorMessage('Ocorreu um erro ao excluir as cotas do banco de dados.');
            setShowErrorModal(true);
        }
    };

    // Preço unitário da cota da rifa
    const pricePerNumber = activeRaffle?.raffle_type === 'brinde' ? 0 : (activeRaffle?.price_per_number || 0);

    // Lógica de agrupamento e estatísticas
    const groupedReservations = React.useMemo(() => {
        const filtered = reservations.filter((r) => {
            if (filter === 'all') return r.status !== 'cancelled';
            return r.status === filter;
        });

        // Totais gerais
        let totalPaidRevenue = 0;
        let totalPendingRevenue = 0;

        // Agrupar por nome + telefone + txid
        const groups: Record<string, {
            id: string; // ID da primeira reserva para referência
            ids: string[]; // Todos os IDs do grupo
            buyer_name: string;
            buyer_phone: string;
            buyer_email: string;
            numbers: string[];
            status: string;
            payment_method: string;
            efi_txid?: string;
            efi_status?: string;
            payment_amount: number;
            created_at: string;
        }> = {};

        filtered.forEach(res => {
            const key = `${res.buyer_name || 'Desconhecido'}-${res.buyer_phone || ''}-${res.efi_txid || 'manual'}`;
            // Se payment_amount está registrado (>0), usa ele; senão usa o preço da cota
            const amount = (Number(res.payment_amount) > 0)
                ? Number(res.payment_amount)
                : pricePerNumber;

            if (res.status === 'paid') {
                totalPaidRevenue += amount;
            } else if (res.status === 'pending') {
                totalPendingRevenue += amount;
            }

            if (!groups[key]) {
                groups[key] = {
                    id: res.id,
                    ids: [res.id],
                    buyer_name: res.buyer_name || 'Desconhecido',
                    buyer_phone: res.buyer_phone || '',
                    buyer_email: res.buyer_email || '',
                    numbers: [res.number],
                    status: res.status,
                    payment_method: res.payment_method || 'manual',
                    efi_txid: res.efi_txid,
                    efi_status: res.efi_status,
                    payment_amount: amount,
                    created_at: res.created_at || ''
                };
            } else {
                groups[key].ids.push(res.id);
                groups[key].numbers.push(res.number);
                groups[key].payment_amount += amount;
                // Se qualquer uma do grupo estiver paga, reflete status
                if (res.status === 'paid') groups[key].status = 'paid';
            }
        });

        // Ordenar por data
        const sorted = Object.values(groups).sort((a, b) => {
            const timeA = a.created_at ? new Date(a.created_at).getTime() : 0;
            const timeB = b.created_at ? new Date(b.created_at).getTime() : 0;
            return (isNaN(timeB) ? 0 : timeB) - (isNaN(timeA) ? 0 : timeA);
        });

        return {
            allGroups: sorted,
            visibleGroups: sorted.slice(0, displayLimit),
            totalPaidRevenue,
            totalPendingRevenue
        };
    }, [reservations, filter, displayLimit, pricePerNumber]);

    const getStatusBadge = (status: string) => {
        switch (status) {
            case 'paid':
                return <span className="bg-green-100 text-green-700 px-3 py-1 rounded-full text-xs font-black">✅ PAGO</span>;
            case 'pending':
                return <span className="bg-yellow-100 text-yellow-700 px-3 py-1 rounded-full text-xs font-black animate-pulse">🟡 PENDENTE</span>;
            case 'cancelled':
                return <span className="bg-red-100 text-red-700 px-3 py-1 rounded-full text-xs font-black">❌ CANCELADO</span>;
            default:
                return null;
        }
    };

    const getPaymentMethodBadge = (method?: string) => {
        if (method === 'efi') {
            return <span className="bg-blue-100 text-blue-700 px-3 py-1 rounded-full text-xs font-black">🤖 EFI</span>;
        }
        return <span className="bg-slate-100 text-slate-600 px-3 py-1 rounded-full text-xs font-black">👤 MANUAL</span>;
    };

    if (isLoading) {
        return (
            <div className="flex items-center justify-center h-64">
                <div className="animate-spin rounded-full h-12 w-12 border-4 border-purple-600 border-t-transparent"></div>
            </div>
        );
    }

    return (
        <div className="space-y-6">
            {/* Header */}
            <div className="flex items-center justify-between flex-wrap gap-3">
                <div>
                    <h2 className="text-2xl font-black text-slate-900">💳 Gerenciamento de Pagamentos</h2>
                    <p className="text-slate-500 font-medium mt-1">
                        {activeRaffle?.title ? `Sorteio: ${activeRaffle.title}` : 'Acompanhamento detalhado das transações'}
                    </p>
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                    <button
                        onClick={handleReconcileEfi}
                        disabled={isReconciling}
                        className="bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white px-4 py-2.5 rounded-xl font-bold transition-colors text-sm shadow-sm flex items-center gap-1.5"
                    >
                        <span>{isReconciling ? '⏳' : '🔄'}</span>
                        <span>{isReconciling ? 'Consultando Efí...' : 'Reconciliar PIX Efí'}</span>
                    </button>
                    <button
                        onClick={onBack}
                        className="bg-slate-100 hover:bg-slate-200 text-slate-700 px-5 py-2.5 rounded-xl font-bold transition-colors text-sm shadow-sm"
                    >
                        ← Voltar ao Painel
                    </button>
                </div>
            </div>

            {conflicts.length > 0 && (
                <div className="bg-red-50 border-2 border-red-300 rounded-2xl p-4 space-y-2">
                    <p className="text-sm font-black text-red-800">
                        🚨 {conflicts.length} conflito(s) de pagamento registrado(s) neste sorteio
                    </p>
                    <div className="space-y-1">
                        {conflicts.map((c: any) => (
                            <p key={c.id} className="text-xs text-red-700 font-medium">
                                • Cota <strong>#{c.number}</strong>: pago por <strong>{c.existing_buyer_name}</strong> ({c.existing_txid}) e também recebido de <strong>{c.conflicting_buyer_name}</strong> ({c.conflicting_txid})
                            </p>
                        ))}
                    </div>
                </div>
            )}

            {/* Quick Metrics Cards */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div className="bg-gradient-to-br from-emerald-500 to-green-600 rounded-2xl p-5 text-white shadow-lg">
                    <div className="flex items-center justify-between mb-2">
                        <span className="text-xs font-black uppercase tracking-wider text-emerald-100">Total Pago Confirmado</span>
                        <span className="text-xl">💰</span>
                    </div>
                    <p className="text-2xl font-black">
                        R$ {groupedReservations.totalPaidRevenue.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                    </p>
                    <p className="text-xs text-emerald-100/80 mt-1 font-medium">Reservas 100% aprovadas</p>
                </div>

                <div className="bg-gradient-to-br from-amber-500 to-yellow-600 rounded-2xl p-5 text-white shadow-lg">
                    <div className="flex items-center justify-between mb-2">
                        <span className="text-xs font-black uppercase tracking-wider text-amber-100">Total Pendente</span>
                        <span className="text-xl">⏳</span>
                    </div>
                    <p className="text-2xl font-black">
                        R$ {groupedReservations.totalPendingRevenue.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                    </p>
                    <p className="text-xs text-amber-100/80 mt-1 font-medium">Aguardando confirmação PIX</p>
                </div>

                <div className="bg-gradient-to-br from-purple-600 to-indigo-700 rounded-2xl p-5 text-white shadow-lg">
                    <div className="flex items-center justify-between mb-2">
                        <span className="text-xs font-black uppercase tracking-wider text-purple-100">Valor por Cota</span>
                        <span className="text-xl">🎟️</span>
                    </div>
                    <p className="text-2xl font-black">
                        {activeRaffle?.raffle_type === 'brinde' ? '100% Grátis' : `R$ ${(activeRaffle?.price_per_number || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`}
                    </p>
                    <p className="text-xs text-purple-100/80 mt-1 font-medium">{groupedReservations.allGroups.length} participantes encontrados</p>
                </div>
            </div>

            {/* Filters */}
            <div className="flex gap-3 flex-wrap">
                <button
                    onClick={() => setFilter('all')}
                    className={`px-4 py-2 rounded-xl font-bold transition-all ${filter === 'all'
                        ? 'bg-purple-600 text-white shadow-lg'
                        : 'bg-white text-slate-600 border-2 border-slate-200 hover:border-purple-300'
                        }`}
                >
                    📋 Todos ({groupedReservations.allGroups.length})
                </button>
                <button
                    onClick={() => setFilter('pending')}
                    className={`px-4 py-2 rounded-xl font-bold transition-all ${filter === 'pending'
                        ? 'bg-yellow-500 text-white shadow-lg'
                        : 'bg-white text-slate-600 border-2 border-slate-200 hover:border-yellow-300'
                        }`}
                >
                    🟡 Pendentes
                </button>
                <button
                    onClick={() => setFilter('paid')}
                    className={`px-4 py-2 rounded-xl font-bold transition-all ${filter === 'paid'
                        ? 'bg-green-500 text-white shadow-lg'
                        : 'bg-white text-slate-600 border-2 border-slate-200 hover:border-green-300'
                        }`}
                >
                    ✅ Pagos
                </button>
            </div>

            {/* Reservations List */}
            <div className="space-y-4">
                {groupedReservations.visibleGroups.length === 0 ? (
                    <div className="bg-white rounded-2xl p-12 text-center border-2 border-slate-100 shadow-sm">
                        <p className="text-4xl mb-4">📭</p>
                        <p className="text-lg font-bold text-slate-400">Nenhuma reserva encontrada</p>
                    </div>
                ) : (
                    groupedReservations.visibleGroups.map((group) => (
                        <div
                            key={group.id}
                            className="bg-white rounded-2xl p-6 shadow-md border-2 border-slate-100 hover:border-purple-200 transition-all"
                        >
                            <div className="flex items-start justify-between gap-4 flex-wrap sm:flex-nowrap">
                                <div className="flex-1 min-w-[200px]">
                                    <div className="flex items-center gap-3 mb-4">
                                        <div className="w-12 h-12 bg-purple-100 text-purple-700 rounded-xl flex items-center justify-center flex-shrink-0 font-black text-xl">
                                            🎟️
                                        </div>
                                        <div>
                                            <h3 className="text-lg font-black text-slate-900">{group.buyer_name}</h3>
                                            <p className="text-xs text-slate-500 font-medium">
                                                {group.created_at && !isNaN(new Date(group.created_at).getTime())
                                                    ? new Date(group.created_at).toLocaleDateString('pt-BR', {
                                                        day: '2-digit',
                                                        month: '2-digit',
                                                        year: 'numeric',
                                                        hour: '2-digit',
                                                        minute: '2-digit',
                                                    })
                                                    : '---'}
                                            </p>
                                        </div>
                                    </div>

                                    {/* Destaque do Valor Pago / a Pagar */}
                                    <div className="mb-4 bg-emerald-50 border-2 border-emerald-200/80 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-inner">
                                        <div>
                                            <span className="text-[11px] font-black text-emerald-800 uppercase tracking-widest block">
                                                {group.status === 'paid' ? '✅ Valor Pago pelo Usuário:' : '⏳ Valor Total da Reserva:'}
                                            </span>
                                            <div className="flex items-baseline gap-2 mt-0.5">
                                                {activeRaffle?.raffle_type === 'brinde' ? (
                                                    <span className="text-xl font-black text-emerald-700">
                                                        🎁 100% Grátis
                                                    </span>
                                                ) : (
                                                    <>
                                                        <span className="text-2xl font-black text-emerald-700">
                                                            R$ {(group.payment_amount || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}
                                                        </span>
                                                        {group.numbers.length > 1 && pricePerNumber > 0 && (
                                                            <span className="text-xs font-bold text-emerald-600 bg-emerald-100/70 px-2 py-0.5 rounded-md">
                                                                ({group.numbers.length} cotas x R$ {pricePerNumber.toFixed(2).replace('.', ',')})
                                                            </span>
                                                        )}
                                                    </>
                                                )}
                                            </div>
                                        </div>

                                        <div className="flex items-center gap-2 flex-wrap">
                                            {getStatusBadge(group.status)}
                                            {getPaymentMethodBadge(group.payment_method)}
                                        </div>
                                    </div>

                                    {/* Números Selecionados */}
                                    <div className="mb-4">
                                        <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-2">
                                            Números Escolhidos ({group.numbers.length} {group.numbers.length === 1 ? 'cota' : 'cotas'}):
                                        </p>
                                        <div className="flex flex-wrap gap-1.5">
                                            {group.numbers.sort().map(num => (
                                                <span key={num} className="bg-purple-50 text-purple-700 border border-purple-100 font-black px-3 py-1 rounded-xl text-sm shadow-sm">
                                                    {num}
                                                </span>
                                            ))}
                                        </div>
                                    </div>

                                    {/* Contato WhatsApp */}
                                    <div className="flex items-center gap-3 mb-2 flex-wrap">
                                        {group.buyer_phone && (
                                            <a
                                                href={`https://wa.me/55${group.buyer_phone.replace(/\D/g, '')}?text=${encodeURIComponent(`Olá ${group.buyer_name}! Entrando em contato sobre a sua reserva no Top Sorte 027 🎉`)}`}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                className="inline-flex items-center gap-1.5 bg-green-500 hover:bg-green-600 text-white px-3.5 py-2 rounded-xl text-xs font-bold transition-all shadow-sm active:scale-95"
                                            >
                                                <span>💬</span> WhatsApp: {group.buyer_phone}
                                            </a>
                                        )}
                                        {group.buyer_email && (
                                            <span className="text-xs text-slate-500 font-medium bg-slate-100 px-3 py-1.5 rounded-xl">
                                                ✉️ {group.buyer_email}
                                            </span>
                                        )}
                                    </div>

                                    {/* Informações Efi */}
                                    {group.payment_method === 'efi' && group.efi_txid && (
                                        <div className="mt-4 p-3.5 bg-blue-50 rounded-xl border border-blue-200">
                                            <p className="text-xs font-bold text-blue-700 mb-1">📝 Detalhes PIX Automático (EFI):</p>
                                            <div className="space-y-1">
                                                <p className="text-xs text-blue-600 truncate">
                                                    <span className="font-bold">TXID:</span> {group.efi_txid}
                                                </p>
                                                {group.efi_status && (
                                                    <p className="text-xs text-blue-600">
                                                        <span className="font-bold">Status PIX:</span> {group.efi_status}
                                                    </p>
                                                )}
                                            </div>
                                        </div>
                                    )}
                                </div>

                                {/* Actions */}
                                <div className="flex flex-col gap-2 w-full sm:w-auto">
                                    {group.status === 'pending' && (
                                        <button
                                            onClick={() => handleConfirmPayment(group.ids)}
                                            className="bg-green-500 hover:bg-green-600 text-white px-5 py-2.5 rounded-xl font-bold text-xs transition-all active:scale-95 shadow-md flex items-center justify-center gap-1.5"
                                        >
                                            ✅ Confirmar Tudo
                                        </button>
                                    )}
                                    <button
                                        onClick={() => handleDeleteReservation(group.ids, group.numbers, group.buyer_name)}
                                        className="bg-red-50 hover:bg-red-100 text-red-600 border border-red-200 px-5 py-2.5 rounded-xl font-bold text-xs transition-all active:scale-95 flex items-center justify-center gap-1.5 shadow-sm"
                                        title="Excluir reserva permanentemente e liberar as cotas na grade"
                                    >
                                        🗑️ Excluir / Liberar Cotas
                                    </button>
                                </div>
                            </div>
                        </div>
                    ))
                )}
            </div>

            {/* Load More Button */}
            {groupedReservations.allGroups.length > groupedReservations.visibleGroups.length && (
                <div className="flex justify-center pt-4">
                    <button
                        onClick={() => setDisplayLimit(prev => prev + 50)}
                        className="bg-white hover:bg-slate-50 text-purple-600 border-2 border-purple-200 px-8 py-3 rounded-2xl font-black shadow-md transition-all active:scale-95 flex items-center gap-2"
                    >
                        <span>⬇️ Carregar mais pagamentos...</span>
                        <span className="text-xs bg-purple-100 px-2 py-0.5 rounded-full">
                            {groupedReservations.allGroups.length - groupedReservations.visibleGroups.length} restantes
                        </span>
                    </button>
                </div>
            )}

            {/* Modals */}
            <ConfirmModal
                isOpen={showConfirmPaymentModal}
                title="Confirmar Pagamento"
                message="Tem certeza que deseja confirmar o pagamento desta reserva?"
                confirmLabel="Confirmar"
                cancelLabel="Cancelar"
                variant="info"
                onConfirm={confirmPayment}
                onCancel={() => {
                    setShowConfirmPaymentModal(false);
                    setPendingActionIds([]);
                }}
            />

            <ConfirmModal
                isOpen={showCancelModal}
                title="Cancelar Reserva"
                message="Tem certeza que deseja cancelar esta reserva? Esta ação não pode ser desfeita."
                confirmLabel="Cancelar Reserva"
                cancelLabel="Não cancelar"
                variant="danger"
                onConfirm={confirmCancelReservation}
                onCancel={() => {
                    setShowCancelModal(false);
                    setPendingActionIds([]);
                }}
            />

            <ConfirmModal
                isOpen={showDeleteModal}
                title="Excluir Reserva e Liberar Cotas"
                message={`Tem certeza que deseja EXCLUIR permanentemente a reserva de "${pendingActionBuyer}" e LIBERAR a(s) cota(s) [ ${pendingActionNumbers.join(', ')} ] na grade do sorteio?`}
                confirmLabel="Sim, Excluir e Liberar"
                cancelLabel="Voltar"
                variant="danger"
                onConfirm={confirmDeleteReservation}
                onCancel={() => {
                    setShowDeleteModal(false);
                    setPendingActionIds([]);
                    setPendingActionNumbers([]);
                    setPendingActionBuyer('');
                }}
            />

            <ConfirmModal
                isOpen={showSuccessModal}
                title="Sucesso!"
                message={successMessage}
                confirmLabel="OK"
                cancelLabel=""
                variant="info"
                onConfirm={() => setShowSuccessModal(false)}
                onCancel={() => setShowSuccessModal(false)}
            />

            <ConfirmModal
                isOpen={showErrorModal}
                title="Erro"
                message={errorMessage}
                confirmLabel="OK"
                cancelLabel=""
                variant="danger"
                onConfirm={() => setShowErrorModal(false)}
                onCancel={() => setShowErrorModal(false)}
            />
        </div>
    );
};

export default PaymentManager;
