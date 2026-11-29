-- ============================================================================
-- TOP SORTE 027 — CORREÇÃO DEFINITIVA DE PERDA DE RESERVAS PAGAS
-- Execute este script INTEIRO no Supabase SQL Editor.
-- ============================================================================

-- 1. Atualizar confirm_efi_payment para NUNCA pular números faltantes quando
--    apenas parte dos números de um txid foi gravada (idempotência completa).
DROP FUNCTION IF EXISTS confirm_efi_payment(TEXT) CASCADE;
DROP FUNCTION IF EXISTS confirm_efi_payment(TEXT, TIMESTAMPTZ) CASCADE;

CREATE FUNCTION confirm_efi_payment(
    p_txid    TEXT,
    p_paid_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_transaction      efi_transactions%ROWTYPE;
    v_numbers          TEXT[];
    v_expected_count   INTEGER := 0;
    v_number           TEXT;
    v_existing         reservations%ROWTYPE;
    v_updated_count    INTEGER := 0;
    v_already_paid_cnt INTEGER := 0;
    v_conflicts        TEXT[] := ARRAY[]::TEXT[];
    v_price_per_number NUMERIC := 0;
BEGIN
    -- Travar a linha da transação para evitar corrida entre webhook + polling + pre-cleanup
    SELECT * INTO v_transaction
    FROM efi_transactions
    WHERE txid = p_txid
    FOR UPDATE;

    IF NOT FOUND THEN
        UPDATE reservations
        SET
            status         = 'paid',
            payment_method = 'efi',
            expires_at     = NULL,
            updated_at     = NOW()
        WHERE efi_txid = p_txid
          AND status <> 'paid';

        GET DIAGNOSTICS v_updated_count = ROW_COUNT;

        RETURN jsonb_build_object(
            'success', true,
            'idempotent', false,
            'updated', v_updated_count,
            'conflicts', '[]'::jsonb
        );
    END IF;

    -- Parsear numbers_json antes da checagem de idempotência para saber quantos números eram esperados
    IF v_transaction.numbers_json IS NOT NULL AND v_transaction.numbers_json <> '' THEN
        BEGIN
            SELECT ARRAY(
                SELECT jsonb_array_elements_text(v_transaction.numbers_json::jsonb)
            ) INTO v_numbers;
            v_expected_count := COALESCE(array_length(v_numbers, 1), 0);
        EXCEPTION WHEN OTHERS THEN
            v_numbers := NULL;
            v_expected_count := 0;
        END;
    END IF;

    -- Idempotência: só retorna sem reprocessar se TODOS os números esperados já estiverem pagos com este txid
    SELECT COUNT(*) INTO v_already_paid_cnt
    FROM reservations
    WHERE efi_txid = p_txid
      AND status = 'paid';

    IF v_transaction.status = 'CONCLUIDA'
       AND ((v_expected_count > 0 AND v_already_paid_cnt >= v_expected_count)
            OR (v_expected_count = 0 AND v_already_paid_cnt > 0)) THEN
        RETURN jsonb_build_object(
            'success', true,
            'idempotent', true,
            'updated', 0,
            'alreadyPaid', v_already_paid_cnt,
            'conflicts', '[]'::jsonb
        );
    END IF;

    -- Primeiro, confirmar reservas já vinculadas diretamente a este txid
    UPDATE reservations
    SET
        status         = 'paid',
        payment_method = 'efi',
        expires_at     = NULL,
        updated_at     = NOW()
    WHERE efi_txid = p_txid
      AND status <> 'paid';

    GET DIAGNOSTICS v_updated_count = ROW_COUNT;

    -- Validar/garantir cada número individualmente sem sobrescrever outro dono pago
    IF v_numbers IS NOT NULL AND v_expected_count > 0 THEN
        v_price_per_number := COALESCE(v_transaction.amount, 0) / v_expected_count;

        FOREACH v_number IN ARRAY v_numbers LOOP
            SELECT * INTO v_existing
            FROM reservations
            WHERE raffle_id = v_transaction.raffle_id
              AND number    = v_number
            FOR UPDATE;

            IF NOT FOUND THEN
                -- Número havia sido deletado: recriar como PAID
                INSERT INTO reservations (
                    raffle_id, number, buyer_name, buyer_phone, buyer_email,
                    status, payment_amount, payment_method, efi_txid, expires_at,
                    created_at, updated_at
                ) VALUES (
                    v_transaction.raffle_id,
                    v_number,
                    COALESCE(v_transaction.buyer_name, ''),
                    COALESCE(v_transaction.buyer_phone, ''),
                    COALESCE(v_transaction.buyer_email, ''),
                    'paid',
                    v_price_per_number,
                    'efi',
                    p_txid,
                    NULL,
                    NOW(),
                    NOW()
                );
                v_updated_count := v_updated_count + 1;

            ELSIF v_existing.status = 'paid' THEN
                IF v_existing.efi_txid IS DISTINCT FROM p_txid THEN
                    -- CONFLITO: Número já foi pago por OUTRO comprador/txid!
                    v_conflicts := array_append(v_conflicts, v_number);

                    INSERT INTO payment_conflicts (
                        raffle_id, number, conflicting_txid, existing_txid,
                        existing_buyer_name, conflicting_buyer_name, amount, notes
                    ) VALUES (
                        v_transaction.raffle_id,
                        v_number,
                        p_txid,
                        v_existing.efi_txid,
                        v_existing.buyer_name,
                        v_transaction.buyer_name,
                        v_price_per_number,
                        'Pagamento recebido após número já pago por outro txid. Dono original preservado.'
                    );
                END IF;
            ELSE
                -- Reserva está pending (mesmo com outro txid não pago) ou cancelled: confirmar para este txid
                UPDATE reservations
                SET
                    status         = 'paid',
                    buyer_name     = COALESCE(NULLIF(v_transaction.buyer_name, ''), buyer_name),
                    buyer_phone    = COALESCE(NULLIF(v_transaction.buyer_phone, ''), buyer_phone),
                    buyer_email    = COALESCE(NULLIF(v_transaction.buyer_email, ''), buyer_email),
                    payment_amount = COALESCE(NULLIF(payment_amount, 0), v_price_per_number),
                    payment_method = 'efi',
                    efi_txid       = p_txid,
                    expires_at     = NULL,
                    updated_at     = NOW()
                WHERE id = v_existing.id;

                v_updated_count := v_updated_count + 1;
            END IF;
        END LOOP;
    END IF;

    -- Marcar transação como CONCLUIDA
    UPDATE efi_transactions
    SET
        status     = 'CONCLUIDA',
        paid_at    = COALESCE(p_paid_at, paid_at, NOW()),
        updated_at = NOW()
    WHERE txid = p_txid;

    RETURN jsonb_build_object(
        'success', true,
        'idempotent', false,
        'updated', v_updated_count,
        'conflicts', to_jsonb(v_conflicts)
    );
END;
$$;

-- 2. Re-vincular update_efi_transaction_status ao confirm_efi_payment (CASCADE do DROP acima)
CREATE OR REPLACE FUNCTION update_efi_transaction_status(
    p_txid    text,
    p_status  text,
    p_paid_at text DEFAULT '',
    p_event   jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_paid_ts timestamptz := NULL;
BEGIN
    IF p_paid_at IS NOT NULL AND p_paid_at <> '' THEN
        v_paid_ts := p_paid_at::timestamptz;
    END IF;

    IF p_status = 'CONCLUIDA' THEN
        RETURN confirm_efi_payment(p_txid, v_paid_ts);
    END IF;

    UPDATE efi_transactions
    SET
        status     = p_status,
        paid_at    = COALESCE(v_paid_ts, paid_at),
        updated_at = NOW()
    WHERE txid = p_txid;

    RETURN jsonb_build_object('success', true, 'updated', 0);
END;
$$;

-- 3. Cleanup seguro: nunca DELETAR reservas que já tiveram PIX gerado;
--    marcar como 'cancelled' para liberar na grade mas preservar histórico/txid para recovery.
DROP FUNCTION IF EXISTS expire_old_reservations();
CREATE FUNCTION expire_old_reservations()
RETURNS TABLE(expired_count INTEGER)
LANGUAGE plpgsql
AS $$
DECLARE
    v_deleted_temp   INTEGER := 0;
    v_cancelled_pix  INTEGER := 0;
BEGIN
    -- 1. Seleções temporárias na grade (sem PIX): expiraram -> liberar imediatamente
    DELETE FROM reservations
    WHERE status = 'pending'
      AND efi_txid IS NULL
      AND expires_at IS NOT NULL
      AND expires_at < NOW();

    GET DIAGNOSTICS v_deleted_temp = ROW_COUNT;

    -- 2. Reservas com PIX gerado: marcar como 'cancelled' após grace period de 5 min
    UPDATE reservations
    SET status     = 'cancelled',
        updated_at = NOW()
    WHERE status = 'pending'
      AND efi_txid IS NOT NULL
      AND expires_at IS NOT NULL
      AND expires_at < NOW() - INTERVAL '5 minutes';

    GET DIAGNOSTICS v_cancelled_pix = ROW_COUNT;

    RETURN QUERY SELECT (v_deleted_temp + v_cancelled_pix);
END;
$$;

DROP FUNCTION IF EXISTS delete_expired_reservations();
CREATE FUNCTION delete_expired_reservations()
RETURNS TABLE(deleted_count INTEGER)
LANGUAGE plpgsql
AS $$
BEGIN
    RETURN QUERY SELECT expired_count FROM expire_old_reservations();
END;
$$;
