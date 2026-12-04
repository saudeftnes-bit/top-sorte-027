-- ============================================================================
-- TOP SORTE 027 — CONSOLIDAÇÃO DEFINITIVA DE INTEGRIDADE, ATOMICIDADE E SEGURANÇA
-- Substitui TODOS os scripts SQL anteriores de reservas/pagamentos/RLS.
-- Execute este arquivo INTEIRO no SQL Editor do Supabase antes do deploy.
-- ============================================================================

-- 1. SCHEMA E COLUNAS GARANTIDAS
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS session_id TEXT;
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS efi_txid VARCHAR(35);
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS payment_method VARCHAR(20) DEFAULT 'manual';
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS payment_amount NUMERIC;

ALTER TABLE efi_transactions ADD COLUMN IF NOT EXISTS numbers_json TEXT;
ALTER TABLE efi_transactions ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS payment_conflicts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    raffle_id UUID NOT NULL,
    number TEXT NOT NULL,
    conflicting_txid TEXT NOT NULL,
    existing_txid TEXT,
    existing_buyer_name TEXT,
    conflicting_buyer_name TEXT,
    amount NUMERIC,
    resolved BOOLEAN DEFAULT FALSE,
    notes TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS efi_txid_locks (
    txid TEXT PRIMARY KEY,
    locked_until TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 2. ÍNDICES DE DESEMPENHO E CONCORRÊNCIA
CREATE INDEX IF NOT EXISTS idx_reservations_raffle_number
    ON reservations (raffle_id, number);

CREATE INDEX IF NOT EXISTS idx_reservations_raffle_status_exp
    ON reservations (raffle_id, status, expires_at);

CREATE INDEX IF NOT EXISTS idx_reservations_efi_txid
    ON reservations (efi_txid)
    WHERE efi_txid IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_reservations_session_id
    ON reservations (session_id)
    WHERE session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_efi_transactions_txid
    ON efi_transactions (txid);

CREATE INDEX IF NOT EXISTS idx_efi_transactions_status_created
    ON efi_transactions (status, created_at);

-- 3. LIMPAR FUNÇÕES E TRIGGERS ANTIGOS CONFLITANTES
DROP TRIGGER IF EXISTS trg_prevent_overwrite_paid ON reservations;
DROP TRIGGER IF EXISTS trg_prevent_wrong_txid_payment ON reservations;
DROP TRIGGER IF EXISTS trg_prevent_duplicate_pix ON reservations;
DROP TRIGGER IF EXISTS set_expiration_on_insert ON reservations;

DROP FUNCTION IF EXISTS prevent_overwrite_paid() CASCADE;
DROP FUNCTION IF EXISTS prevent_insert_over_paid() CASCADE;
DROP FUNCTION IF EXISTS prevent_wrong_txid_payment() CASCADE;
DROP FUNCTION IF EXISTS prevent_duplicate_pix() CASCADE;
DROP FUNCTION IF EXISTS set_reservation_expiration() CASCADE;

DROP FUNCTION IF EXISTS reserve_number_atomic(uuid, text, text, integer) CASCADE;
DROP FUNCTION IF EXISTS reserve_number_atomic(text, text, text, integer) CASCADE;
DROP FUNCTION IF EXISTS release_session_number(uuid, text, text) CASCADE;
DROP FUNCTION IF EXISTS release_session_selections(uuid, text) CASCADE;

DROP FUNCTION IF EXISTS lock_numbers_for_pix(uuid, text[], text, text, text, text, integer) CASCADE;
DROP FUNCTION IF EXISTS lock_numbers_for_pix(text, text[], text, text, text, text, integer) CASCADE;
DROP FUNCTION IF EXISTS finalize_pix_charge_lock(text, uuid, numeric, text, text, text, text, text, text, text, text[], timestamptz) CASCADE;
DROP FUNCTION IF EXISTS release_pix_lock(uuid, text[], text) CASCADE;
DROP FUNCTION IF EXISTS release_verified_expired_pix(text, boolean) CASCADE;
DROP FUNCTION IF EXISTS create_manual_reservation_atomic(uuid, text, text, text, text[], text, numeric) CASCADE;
DROP FUNCTION IF EXISTS admin_confirm_manual_payment(uuid, numeric) CASCADE;
DROP FUNCTION IF EXISTS claim_efi_txid_processing(text, integer) CASCADE;
DROP FUNCTION IF EXISTS release_efi_txid_processing(text) CASCADE;
DROP FUNCTION IF EXISTS normalize_raffle_number(text, integer) CASCADE;
DROP FUNCTION IF EXISTS admin_delete_raffle(uuid) CASCADE;
DROP FUNCTION IF EXISTS admin_reset_raffle(uuid) CASCADE;

DROP FUNCTION IF EXISTS confirm_efi_payment(text) CASCADE;
DROP FUNCTION IF EXISTS confirm_efi_payment(text, timestamptz) CASCADE;
DROP FUNCTION IF EXISTS confirm_payment_by_txid(text, uuid) CASCADE;
DROP FUNCTION IF EXISTS confirm_payment_by_txid(text, text) CASCADE;
DROP FUNCTION IF EXISTS update_efi_transaction_status(text, text, text, jsonb) CASCADE;
DROP FUNCTION IF EXISTS update_efi_transaction_status(varchar, varchar, text, jsonb) CASCADE;

DROP FUNCTION IF EXISTS expire_old_reservations() CASCADE;
DROP FUNCTION IF EXISTS delete_expired_reservations() CASCADE;
DROP FUNCTION IF EXISTS cancel_reservation_atomic(uuid, text[], text) CASCADE;
DROP FUNCTION IF EXISTS auto_finish_raffle_if_complete(uuid) CASCADE;

-- 4. TRIGGER DE PROTEÇÃO ABSOLUTA DE RESERVAS PAGAS E PIX ATIVOS
CREATE FUNCTION prevent_overwrite_paid()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.status = 'paid'
           AND COALESCE(current_setting('app.allow_paid_delete', true), '') <> 'true' THEN
            RAISE EXCEPTION 'PROTEÇÃO: Número % (raffle %) já está pago e não pode ser excluído.',
                OLD.number, OLD.raffle_id;
        END IF;

        IF OLD.status = 'pending'
           AND OLD.efi_txid IS NOT NULL
           AND COALESCE(current_setting('app.allow_verified_pix_release', true), '') <> 'true' THEN
            RAISE EXCEPTION 'PROTEÇÃO: Número % (raffle %) possui PIX vinculado (%) e não pode ser excluído sem verificação na Efí.',
                OLD.number, OLD.raffle_id, OLD.efi_txid;
        END IF;

        RETURN OLD;
    END IF;

    IF OLD.status = 'paid' THEN
        IF NEW.status <> 'paid' THEN
            RAISE EXCEPTION 'PROTEÇÃO: Número % (raffle %) já está pago e não pode voltar para status %.',
                OLD.number, OLD.raffle_id, NEW.status;
        END IF;

        IF OLD.efi_txid IS NOT NULL AND NEW.efi_txid IS DISTINCT FROM OLD.efi_txid THEN
            RAISE EXCEPTION 'PROTEÇÃO: Número % (raffle %) já pertence ao txid % e não pode ser transferido para %.',
                OLD.number, OLD.raffle_id, OLD.efi_txid, NEW.efi_txid;
        END IF;

        IF OLD.buyer_name IS NOT NULL AND OLD.buyer_name <> '' AND NEW.buyer_name IS DISTINCT FROM OLD.buyer_name THEN
            RAISE EXCEPTION 'PROTEÇÃO: Número % (raffle %) já pertence a % e não pode ser transferido para %.',
                OLD.number, OLD.raffle_id, OLD.buyer_name, NEW.buyer_name;
        END IF;
    ELSIF OLD.status = 'pending'
       AND OLD.efi_txid IS NOT NULL
       AND COALESCE(current_setting('app.allow_verified_pix_release', true), '') <> 'true' THEN
        IF NEW.status = 'paid' THEN
            IF NEW.efi_txid IS DISTINCT FROM OLD.efi_txid THEN
                RAISE EXCEPTION 'PROTEÇÃO: Número % (raffle %) está travado pelo txid % e não pode ser pago pelo txid %.',
                    OLD.number, OLD.raffle_id, OLD.efi_txid, NEW.efi_txid;
            END IF;
        ELSE
            IF NEW.status <> 'pending' OR NEW.efi_txid IS DISTINCT FROM OLD.efi_txid THEN
                RAISE EXCEPTION 'PROTEÇÃO: Número % (raffle %) possui PIX vinculado (%) e não pode ser liberado sem verificação na Efí.',
                    OLD.number, OLD.raffle_id, OLD.efi_txid;
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_prevent_overwrite_paid
    BEFORE UPDATE OR DELETE ON reservations
    FOR EACH ROW
    EXECUTE FUNCTION prevent_overwrite_paid();

-- 4b. PADRONIZAÇÃO GLOBAL DE NÚMEROS DE COTA (MESMA REGRA DO FRONTEND E BACKEND)
CREATE FUNCTION normalize_raffle_number(
    p_number        text,
    p_total_numbers integer DEFAULT 100
)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
DECLARE
    v_trimmed text := trim(COALESCE(p_number, ''));
    v_total   integer := COALESCE(p_total_numbers, 0);
    v_pad     integer := CASE WHEN v_total > 1000 THEN 4 WHEN v_total > 100 THEN 3 ELSE 2 END;
    v_val     bigint;
BEGIN
    IF v_trimmed = '' THEN
        RETURN NULL;
    END IF;

    IF v_trimmed ~ '^\d+$' THEN
        v_val := v_trimmed::bigint;
        IF v_total > 0 AND (v_val < 0 OR v_val >= v_total) THEN
            RETURN NULL;
        END IF;
        RETURN lpad(v_val::text, v_pad, '0');
    END IF;

    RETURN NULL;
END;
$$;

-- 5. SELEÇÃO TEMPORÁRIA ATÔMICA NA GRADE (PÚBLICA VIA RPC)
CREATE FUNCTION reserve_number_atomic(
    p_raffle_id       uuid,
    p_number          text,
    p_session_id      text,
    p_expires_minutes integer DEFAULT 3
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_existing      reservations%ROWTYPE;
    v_raffle_status text;
    v_total_numbers integer;
    v_minutes       integer := GREATEST(COALESCE(p_expires_minutes, 3), 1);
    v_expires_at    timestamptz;
    v_clean_number  text;
BEGIN
    IF p_session_id IS NULL OR trim(p_session_id) = '' THEN
        RETURN jsonb_build_object('success', false, 'reason', 'invalid_session', 'message', 'Sessão inválida.');
    END IF;

    SELECT status, total_numbers INTO v_raffle_status, v_total_numbers
    FROM raffles
    WHERE id = p_raffle_id;

    IF NOT FOUND OR v_raffle_status <> 'active' THEN
        RETURN jsonb_build_object('success', false, 'reason', 'inactive', 'message', 'Este sorteio não está ativo no momento.');
    END IF;

    v_clean_number := normalize_raffle_number(p_number, v_total_numbers);
    IF v_clean_number IS NULL THEN
        RETURN jsonb_build_object('success', false, 'reason', 'invalid_number', 'message', 'Número inválido para esta rifa.');
    END IF;

    -- Serializa cliques/checkouts simultâneos no mesmo (raffle_id, number), mesmo antes da linha existir
    IF NOT pg_try_advisory_xact_lock(hashtextextended(p_raffle_id::text || '|' || v_clean_number, 0)) THEN
        RETURN jsonb_build_object(
            'success', false,
            'reason', 'concurrent',
            'message', 'Este número está sendo selecionado por outro participante neste exato instante.'
        );
    END IF;

    SELECT * INTO v_existing
    FROM reservations
    WHERE raffle_id = p_raffle_id
      AND number    = v_clean_number
    FOR UPDATE SKIP LOCKED;

    IF FOUND THEN
        IF v_existing.status = 'paid' THEN
            RETURN jsonb_build_object(
                'success', false,
                'reason', 'paid',
                'message', 'Este número já foi adquirido e pago.'
            );
        END IF;

        -- Número com PIX vinculado NUNCA pode ser sobrescrito por clique na grade,
        -- mesmo após expires_at — somente o servidor libera após verificar/cancelar na Efí.
        IF v_existing.status = 'pending' AND v_existing.efi_txid IS NOT NULL THEN
            RETURN jsonb_build_object(
                'success', false,
                'reason', 'pix_active',
                'message', 'Este número está reservado em uma cobrança PIX em processamento.'
            );
        END IF;

        IF v_existing.status = 'pending'
           AND (v_existing.expires_at IS NULL OR v_existing.expires_at > NOW()) THEN
            IF v_existing.session_id IS NULL OR v_existing.session_id IS DISTINCT FROM p_session_id THEN
                RETURN jsonb_build_object(
                    'success', false,
                    'reason', 'reserved',
                    'message', 'Este número está temporariamente reservado por outro participante.'
                );
            END IF;
        END IF;

        v_expires_at := NOW() + (v_minutes || ' minutes')::interval;

        UPDATE reservations SET
            session_id  = p_session_id,
            buyer_name  = p_session_id,
            buyer_email = 'temp_' || p_session_id || '@selecting.local',
            buyer_phone = '',
            status      = 'pending',
            efi_txid    = NULL,
            expires_at  = v_expires_at,
            updated_at  = NOW()
        WHERE id = v_existing.id
          AND status <> 'paid'
          AND NOT (status = 'pending' AND efi_txid IS NOT NULL);
    ELSE
        PERFORM 1 FROM reservations
        WHERE raffle_id = p_raffle_id
          AND number    = v_clean_number;

        IF FOUND THEN
            RETURN jsonb_build_object(
                'success', false,
                'reason', 'concurrent',
                'message', 'Este número está sendo selecionado por outro participante neste exato instante.'
            );
        END IF;

        v_expires_at := NOW() + (v_minutes || ' minutes')::interval;

        INSERT INTO reservations (
            raffle_id, number, session_id, buyer_name, buyer_email, buyer_phone,
            status, efi_txid, expires_at, created_at, updated_at
        ) VALUES (
            p_raffle_id, v_clean_number, p_session_id, p_session_id,
            'temp_' || p_session_id || '@selecting.local',
            '', 'pending', NULL, v_expires_at, NOW(), NOW()
        );
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'reason', 'ok',
        'message', 'Número selecionado com sucesso.',
        'expires_at', v_expires_at
    );

EXCEPTION
    WHEN unique_violation THEN
        RETURN jsonb_build_object(
            'success', false,
            'reason', 'conflict',
            'message', 'Este número acabou de ser reservado por outro participante.'
        );
    WHEN OTHERS THEN
        RETURN jsonb_build_object(
            'success', false,
            'reason', 'error',
            'message', SQLERRM
        );
END;
$$;

-- 6. LIBERAÇÃO SEGURA DE SELEÇÕES TEMPORÁRIAS DA SESSÃO (SEM PIX)
CREATE FUNCTION release_session_number(
    p_raffle_id  uuid,
    p_number     text,
    p_session_id text
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_deleted integer := 0;
BEGIN
    IF p_session_id IS NULL OR trim(p_session_id) = '' THEN
        RETURN 0;
    END IF;

    DELETE FROM reservations
    WHERE raffle_id = p_raffle_id
      AND number    = trim(p_number)
      AND status    = 'pending'
      AND efi_txid  IS NULL
      AND (session_id = p_session_id OR buyer_name = p_session_id);

    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    RETURN v_deleted;
END;
$$;

CREATE FUNCTION release_session_selections(
    p_raffle_id  uuid,
    p_session_id text
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_deleted integer := 0;
BEGIN
    IF p_session_id IS NULL OR trim(p_session_id) = '' THEN
        RETURN 0;
    END IF;

    DELETE FROM reservations
    WHERE raffle_id = p_raffle_id
      AND status    = 'pending'
      AND efi_txid  IS NULL
      AND (session_id = p_session_id OR buyer_name = p_session_id);

    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    RETURN v_deleted;
END;
$$;

-- 7. BLOQUEIO ATÔMICO PARA CRIAÇÃO DE PIX (SOMENTE SERVIDOR / SERVICE_ROLE)
--    - Serializa por advisory lock 64-bit em ordem determinística (evita race mesmo sem linha no banco).
--    - NUNCA sobrescreve ou zera efi_txid de cobrança vinculada (mesmo após expires_at)!
--    - Se houver PIX expirado de outro comprador, sinaliza EXPIRED_PIX_NEEDS_CHECK para o servidor
--      verificar/cancelar diretamente na Efí antes de liberar.
CREATE FUNCTION lock_numbers_for_pix(
    p_raffle_id       uuid,
    p_numbers         text[],
    p_buyer_name      text,
    p_buyer_phone     text,
    p_buyer_email     text,
    p_session_id      text,
    p_timeout_seconds integer DEFAULT 900
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_sorted_numbers      text[];
    v_lock_key            bigint;
    v_number              text;
    v_raffle_status       text;
    v_total_numbers       integer;
    v_existing            reservations%ROWTYPE;
    v_blocked             text[] := ARRAY[]::text[];
    v_active_txids        text[] := ARRAY[]::text[];
    v_pix_conflicts       text[] := ARRAY[]::text[];
    v_expired_txids       text[] := ARRAY[]::text[];
    v_expired_pix_numbers text[] := ARRAY[]::text[];
    v_reuse_txid          text;
    v_reuse_tx_status     text;
    v_tx_row_count        integer := 0;
    v_locked_cnt          integer := 0;
    v_expires_at          timestamptz;
    v_timeout             integer := GREATEST(COALESCE(p_timeout_seconds, 300), 60);
    v_clean_buyer         text := trim(COALESCE(p_buyer_name, ''));
    v_clean_session       text := trim(COALESCE(p_session_id, ''));
BEGIN
    IF v_clean_session = '' OR v_clean_buyer = '' THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_SESSION',
            'message', 'Sessão ou comprador inválido.',
            'numbers', ARRAY[]::text[]
        );
    END IF;

    SELECT status, total_numbers INTO v_raffle_status, v_total_numbers
    FROM raffles
    WHERE id = p_raffle_id
    FOR SHARE;

    IF NOT FOUND OR v_raffle_status <> 'active' THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'RAFFLE_INACTIVE',
            'message', 'Esta rifa não está ativa para compras no momento.',
            'numbers', ARRAY[]::text[]
        );
    END IF;

    SELECT ARRAY(
        SELECT DISTINCT normalize_raffle_number(n, v_total_numbers)
        FROM unnest(p_numbers) AS n
        WHERE normalize_raffle_number(n, v_total_numbers) IS NOT NULL
        ORDER BY 1
    ) INTO v_sorted_numbers;

    IF v_sorted_numbers IS NULL OR array_length(v_sorted_numbers, 1) IS NULL THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_NUMBERS',
            'message', 'Nenhum número válido selecionado.',
            'numbers', ARRAY[]::text[]
        );
    END IF;

    -- Fase 0: Advisory locks 64-bit em ordem determinística (serializa mesmo se a linha não existir)
    FOR v_lock_key IN
        SELECT DISTINCT hashtextextended(p_raffle_id::text || '|' || n, 0) AS lk
        FROM unnest(v_sorted_numbers) AS n
        ORDER BY lk
    LOOP
        PERFORM pg_advisory_xact_lock(v_lock_key);
    END LOOP;

    -- Fase 1: Adquirir locks FOR UPDATE nas linhas existentes
    FOREACH v_number IN ARRAY v_sorted_numbers LOOP
        SELECT * INTO v_existing
        FROM reservations
        WHERE raffle_id = p_raffle_id
          AND number    = v_number
        FOR UPDATE;

        IF FOUND THEN
            IF v_existing.status = 'paid' THEN
                v_blocked := array_append(v_blocked, v_number);

            ELSIF v_existing.status = 'pending' THEN
                IF v_existing.efi_txid IS NOT NULL THEN
                    IF v_existing.session_id IS NOT NULL
                       AND v_existing.session_id = v_clean_session THEN
                        IF NOT (v_existing.efi_txid = ANY(v_active_txids)) THEN
                            v_active_txids := array_append(v_active_txids, v_existing.efi_txid);
                        END IF;
                        v_pix_conflicts := array_append(v_pix_conflicts, v_number);
                    ELSIF v_existing.expires_at IS NOT NULL AND v_existing.expires_at <= NOW() THEN
                        -- PIX vencido no relógio: exige verificação/cancelamento na Efí pelo servidor antes de liberar
                        IF NOT (v_existing.efi_txid = ANY(v_expired_txids)) THEN
                            v_expired_txids := array_append(v_expired_txids, v_existing.efi_txid);
                        END IF;
                        v_expired_pix_numbers := array_append(v_expired_pix_numbers, v_number);
                    ELSE
                        -- PIX ativo de outro comprador/sessão
                        v_blocked := array_append(v_blocked, v_number);
                    END IF;

                ELSIF v_existing.expires_at IS NULL OR v_existing.expires_at > NOW() THEN
                    -- Seleção temporária (ou reserva manual pendente): só a própria sessão dona pode assumir
                    IF v_existing.session_id IS NULL OR v_existing.session_id IS DISTINCT FROM v_clean_session THEN
                        v_blocked := array_append(v_blocked, v_number);
                    END IF;
                END IF;
            END IF;
        END IF;
    END LOOP;

    IF array_length(v_blocked, 1) > 0 THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'NUMBERS_TAKEN',
            'message', 'Um ou mais números selecionados não estão disponíveis.',
            'numbers', v_blocked
        );
    END IF;

    IF array_length(v_expired_txids, 1) > 0 THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'EXPIRED_PIX_NEEDS_CHECK',
            'message', 'Verificando encerramento de cobrança PIX anterior.',
            'expired_txids', v_expired_txids,
            'numbers', v_expired_pix_numbers
        );
    END IF;

    -- Checar reuso idempotente se esta sessão já gerou PIX ativo para estes números
    IF array_length(v_active_txids, 1) > 0 THEN
        IF array_length(v_active_txids, 1) = 1
           AND array_length(v_pix_conflicts, 1) = array_length(v_sorted_numbers, 1) THEN
            v_reuse_txid := v_active_txids[1];

            SELECT status INTO v_reuse_tx_status
            FROM efi_transactions
            WHERE txid = v_reuse_txid;

            SELECT COUNT(*) INTO v_tx_row_count
            FROM reservations
            WHERE raffle_id = p_raffle_id
              AND efi_txid  = v_reuse_txid
              AND status    = 'pending';

            IF v_reuse_tx_status = 'ATIVA' AND v_tx_row_count = array_length(v_sorted_numbers, 1) THEN
                RETURN jsonb_build_object(
                    'success', true,
                    'reused', true,
                    'existing_txid', v_reuse_txid,
                    'numbers', v_sorted_numbers,
                    'message', 'Cobrança PIX ativa reutilizada com segurança.'
                );
            END IF;
        END IF;

        -- Outro caso: conflito parcial com PIX ativo da própria sessão (não apaga efi_txid!)
        RETURN jsonb_build_object(
            'success', false,
            'code', 'ACTIVE_PIX_EXISTS',
            'message', 'Já existe uma cobrança PIX ativa em andamento para parte destes números. Conclua ou aguarde a expiração dela.',
            'numbers', v_pix_conflicts
        );
    END IF;

    -- Fase 2: Reservar todos atomicamente (jamais sobrescreve pago nem pending com efi_txid)
    v_expires_at := NOW() + (v_timeout || ' seconds')::interval;

    FOREACH v_number IN ARRAY v_sorted_numbers LOOP
        INSERT INTO reservations (
            raffle_id, number, session_id, buyer_name, buyer_phone, buyer_email,
            status, efi_txid, expires_at, created_at, updated_at
        ) VALUES (
            p_raffle_id, v_number, v_clean_session, v_clean_buyer,
            COALESCE(p_buyer_phone, ''), COALESCE(p_buyer_email, ''),
            'pending', NULL, v_expires_at, NOW(), NOW()
        )
        ON CONFLICT (raffle_id, number) DO UPDATE SET
            session_id  = EXCLUDED.session_id,
            buyer_name  = EXCLUDED.buyer_name,
            buyer_phone = EXCLUDED.buyer_phone,
            buyer_email = EXCLUDED.buyer_email,
            status      = 'pending',
            efi_txid    = NULL,
            expires_at  = EXCLUDED.expires_at,
            updated_at  = NOW()
        WHERE reservations.status <> 'paid'
          AND NOT (reservations.status = 'pending' AND reservations.efi_txid IS NOT NULL);
    END LOOP;

    SELECT COUNT(*) INTO v_locked_cnt
    FROM reservations
    WHERE raffle_id  = p_raffle_id
      AND number     = ANY(v_sorted_numbers)
      AND status     = 'pending'
      AND efi_txid   IS NULL
      AND session_id = v_clean_session;

    IF v_locked_cnt <> array_length(v_sorted_numbers, 1) THEN
        RAISE EXCEPTION 'Falha de integridade ao travar números (% de % travados).', v_locked_cnt, array_length(v_sorted_numbers, 1);
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'reused', false,
        'message', 'Números travados com sucesso para emissão do PIX.',
        'numbers', v_sorted_numbers,
        'expires_at', v_expires_at
    );

EXCEPTION
    WHEN OTHERS THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'LOCK_ERROR',
            'message', 'Erro interno ao reservar números: ' || SQLERRM,
            'numbers', v_sorted_numbers
        );
END;
$$;

-- 8. FINALIZAÇÃO ATÔMICA DO VÍNCULO TXID <-> Efi_Transactions <-> Reservations
--    Tudo em UMA transação: ou grava 100% dos números + efi_transactions, ou faz rollback completo.
CREATE FUNCTION finalize_pix_charge_lock(
    p_txid           text,
    p_raffle_id      uuid,
    p_amount         numeric,
    p_status         text,
    p_pix_copia_cola text,
    p_qr_code_url    text,
    p_buyer_name     text,
    p_buyer_phone    text,
    p_buyer_email    text,
    p_session_id     text,
    p_numbers        text[],
    p_expires_at     timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_sorted_numbers text[];
    v_lock_key       bigint;
    v_expected_count integer := 0;
    v_raffle_status  text;
    v_total_numbers  integer;
    v_number         text;
    v_existing       reservations%ROWTYPE;
    v_bound_count    integer := 0;
    v_clean_buyer    text := trim(COALESCE(p_buyer_name, ''));
    v_clean_session  text := trim(COALESCE(p_session_id, ''));
BEGIN
    SELECT status, total_numbers INTO v_raffle_status, v_total_numbers
    FROM raffles
    WHERE id = p_raffle_id
    FOR SHARE;

    IF NOT FOUND OR v_raffle_status <> 'active' THEN
        RAISE EXCEPTION 'Rifa % não está mais ativa ao finalizar cobrança %.', p_raffle_id, p_txid;
    END IF;

    SELECT ARRAY(
        SELECT DISTINCT normalize_raffle_number(n, v_total_numbers)
        FROM unnest(p_numbers) AS n
        WHERE normalize_raffle_number(n, v_total_numbers) IS NOT NULL
        ORDER BY 1
    ) INTO v_sorted_numbers;

    v_expected_count := COALESCE(array_length(v_sorted_numbers, 1), 0);
    IF v_expected_count = 0 OR v_clean_session = '' THEN
        RAISE EXCEPTION 'Lista de números ou sessão inválida ao finalizar cobrança %.', p_txid;
    END IF;

    FOR v_lock_key IN
        SELECT DISTINCT hashtextextended(p_raffle_id::text || '|' || n, 0) AS lk
        FROM unnest(v_sorted_numbers) AS n
        ORDER BY lk
    LOOP
        PERFORM pg_advisory_xact_lock(v_lock_key);
    END LOOP;

    -- Travar todas as linhas em ordem determinística e validar posse exclusiva do lock
    FOREACH v_number IN ARRAY v_sorted_numbers LOOP
        SELECT * INTO v_existing
        FROM reservations
        WHERE raffle_id = p_raffle_id
          AND number    = v_number
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Reserva do número % não encontrada ao vincular txid %.', v_number, p_txid;
        END IF;

        IF v_existing.status <> 'pending' THEN
            RAISE EXCEPTION 'Número % não está mais pending (status atual: %) ao vincular txid %.', v_number, v_existing.status, p_txid;
        END IF;

        IF v_existing.efi_txid IS NOT NULL AND v_existing.efi_txid <> p_txid THEN
            RAISE EXCEPTION 'Número % já vinculado a outro txid (%) ao tentar vincular %.', v_number, v_existing.efi_txid, p_txid;
        END IF;

        IF v_existing.session_id IS NULL OR v_existing.session_id IS DISTINCT FROM v_clean_session THEN
            RAISE EXCEPTION 'Número % pertence a outra sessão/comprador ao vincular txid %.', v_number, p_txid;
        END IF;
    END LOOP;

    -- Registrar transação na efi_transactions
    INSERT INTO efi_transactions (
        txid, raffle_id, amount, status, pix_copia_cola, qr_code_url,
        buyer_name, buyer_email, buyer_phone, numbers_json, expires_at,
        created_at, updated_at
    ) VALUES (
        p_txid, p_raffle_id, p_amount, COALESCE(p_status, 'ATIVA'),
        p_pix_copia_cola, p_qr_code_url, v_clean_buyer,
        COALESCE(p_buyer_email, ''), COALESCE(p_buyer_phone, ''),
        to_jsonb(v_sorted_numbers)::text, p_expires_at,
        NOW(), NOW()
    );

    -- Vincular txid em 100% das reservas travadas
    UPDATE reservations
    SET
        efi_txid       = p_txid,
        payment_method = 'efi',
        buyer_name     = v_clean_buyer,
        buyer_phone    = COALESCE(p_buyer_phone, ''),
        buyer_email    = COALESCE(p_buyer_email, ''),
        expires_at     = p_expires_at,
        updated_at     = NOW()
    WHERE raffle_id  = p_raffle_id
      AND number     = ANY(v_sorted_numbers)
      AND status     = 'pending'
      AND session_id = v_clean_session
      AND (efi_txid IS NULL OR efi_txid = p_txid);

    -- Verificação forte dentro da mesma transação
    SELECT COUNT(*) INTO v_bound_count
    FROM reservations
    WHERE raffle_id = p_raffle_id
      AND number    = ANY(v_sorted_numbers)
      AND status    = 'pending'
      AND efi_txid  = p_txid;

    IF v_bound_count <> v_expected_count THEN
        RAISE EXCEPTION 'Vínculo incompleto para txid %: % de % números vinculados.', p_txid, v_bound_count, v_expected_count;
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'txid', p_txid,
        'bound_count', v_bound_count,
        'expected_count', v_expected_count
    );
END;
$$;

-- 9. ROLLBACK DE LOCK TEMPORÁRIO SEM TXID (QUANDO A CRIAÇÃO NA EFÍ FALHA)
CREATE FUNCTION release_pix_lock(
    p_raffle_id  uuid,
    p_numbers    text[],
    p_session_id text
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_deleted integer := 0;
BEGIN
    DELETE FROM reservations
    WHERE raffle_id = p_raffle_id
      AND number    = ANY(p_numbers)
      AND status    = 'pending'
      AND efi_txid  IS NULL
      AND (p_session_id IS NULL OR p_session_id = '' OR session_id = p_session_id OR buyer_name = p_session_id);

    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    RETURN v_deleted;
END;
$$;

-- 10. CONFIRMAÇÃO ATÔMICA E IDEMPOTENTE DE PAGAMENTO EFÍ
CREATE FUNCTION confirm_efi_payment(
    p_txid    text,
    p_paid_at timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_transaction      efi_transactions%ROWTYPE;
    v_total_numbers    integer;
    v_numbers          text[];
    v_lock_key         bigint;
    v_expected_count   integer := 0;
    v_number           text;
    v_existing         reservations%ROWTYPE;
    v_updated_count    integer := 0;
    v_already_paid_cnt integer := 0;
    v_final_paid_cnt   integer := 0;
    v_conflicts        text[] := ARRAY[]::text[];
    v_price_per_number numeric := 0;
    v_tx_buyer_name    text := '';
BEGIN
    -- Travar linha da transação para evitar corrida entre webhook, polling e cron
    SELECT * INTO v_transaction
    FROM efi_transactions
    WHERE txid = p_txid
    FOR UPDATE;

    IF NOT FOUND THEN
        PERFORM pg_advisory_xact_lock(hashtextextended('tx:' || p_txid, 0));

        UPDATE reservations
        SET
            status         = 'paid',
            payment_method = 'efi',
            expires_at     = NULL,
            updated_at     = NOW()
        WHERE efi_txid = p_txid
          AND status   <> 'paid';

        GET DIAGNOSTICS v_updated_count = ROW_COUNT;

        SELECT COUNT(*) INTO v_final_paid_cnt
        FROM reservations
        WHERE efi_txid = p_txid
          AND status   = 'paid';

        RETURN jsonb_build_object(
            'success', (v_final_paid_cnt > 0),
            'idempotent', false,
            'updated', v_updated_count,
            'confirmed_count', v_final_paid_cnt,
            'expected_count', v_final_paid_cnt,
            'all_confirmed', (v_final_paid_cnt > 0),
            'conflicts', '[]'::jsonb
        );
    END IF;

    SELECT total_numbers INTO v_total_numbers
    FROM raffles
    WHERE id = v_transaction.raffle_id;

    v_tx_buyer_name := trim(COALESCE(v_transaction.buyer_name, ''));
    IF v_tx_buyer_name LIKE 'session\_%' ESCAPE '\' THEN
        v_tx_buyer_name := '';
    END IF;

    -- Parsear e normalizar numbers_json antes da checagem de idempotência
    IF v_transaction.numbers_json IS NOT NULL AND v_transaction.numbers_json <> '' THEN
        BEGIN
            SELECT ARRAY(
                SELECT DISTINCT COALESCE(normalize_raffle_number(val, v_total_numbers), trim(val))
                FROM jsonb_array_elements_text(v_transaction.numbers_json::jsonb) AS val
                WHERE trim(val) <> ''
                ORDER BY 1
            ) INTO v_numbers;
            v_expected_count := COALESCE(array_length(v_numbers, 1), 0);
        EXCEPTION WHEN OTHERS THEN
            v_numbers := NULL;
            v_expected_count := 0;
        END;
    END IF;

    SELECT COUNT(*) INTO v_already_paid_cnt
    FROM reservations
    WHERE efi_txid = p_txid
      AND status   = 'paid';

    -- Curto-circuito idempotente APENAS se já estiver CONCLUIDA e 100% das cotas esperadas confirmadas
    IF v_transaction.status = 'CONCLUIDA'
       AND v_expected_count > 0
       AND v_already_paid_cnt >= v_expected_count THEN
        RETURN jsonb_build_object(
            'success', true,
            'idempotent', true,
            'updated', 0,
            'alreadyPaid', v_already_paid_cnt,
            'confirmed_count', v_already_paid_cnt,
            'expected_count', v_expected_count,
            'all_confirmed', true,
            'conflicts', '[]'::jsonb
        );
    END IF;

    -- Garantir cada número em ordem determinística (sem sobrescrever dono pago ou PIX distinto)
    IF v_numbers IS NOT NULL AND v_expected_count > 0 THEN
        v_price_per_number := COALESCE(v_transaction.amount, 0) / v_expected_count;

        FOR v_lock_key IN
            SELECT DISTINCT hashtextextended(v_transaction.raffle_id::text || '|' || n, 0) AS lk
            FROM unnest(v_numbers) AS n
            ORDER BY lk
        LOOP
            PERFORM pg_advisory_xact_lock(v_lock_key);
        END LOOP;

        FOREACH v_number IN ARRAY v_numbers LOOP
            SELECT * INTO v_existing
            FROM reservations
            WHERE raffle_id = v_transaction.raffle_id
              AND number    = v_number
            FOR UPDATE;

            IF NOT FOUND THEN
                INSERT INTO reservations (
                    raffle_id, number, buyer_name, buyer_phone, buyer_email,
                    status, payment_amount, payment_method, efi_txid, expires_at,
                    created_at, updated_at
                ) VALUES (
                    v_transaction.raffle_id,
                    v_number,
                    v_tx_buyer_name,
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
                    v_conflicts := array_append(v_conflicts, v_number);

                    IF NOT EXISTS (
                        SELECT 1 FROM payment_conflicts
                        WHERE raffle_id        = v_transaction.raffle_id
                          AND number           = v_number
                          AND conflicting_txid = p_txid
                    ) THEN
                        INSERT INTO payment_conflicts (
                            raffle_id, number, conflicting_txid, existing_txid,
                            existing_buyer_name, conflicting_buyer_name, amount, notes
                        ) VALUES (
                            v_transaction.raffle_id,
                            v_number,
                            p_txid,
                            v_existing.efi_txid,
                            v_existing.buyer_name,
                            v_tx_buyer_name,
                            v_price_per_number,
                            'Pagamento recebido após número já pago por outro txid. Dono original preservado.'
                        );
                    END IF;
                END IF;
            ELSIF v_existing.status = 'pending'
               AND v_existing.efi_txid IS NOT NULL
               AND v_existing.efi_txid IS DISTINCT FROM p_txid THEN
                v_conflicts := array_append(v_conflicts, v_number);

                IF NOT EXISTS (
                    SELECT 1 FROM payment_conflicts
                    WHERE raffle_id        = v_transaction.raffle_id
                      AND number           = v_number
                      AND conflicting_txid = p_txid
                ) THEN
                    INSERT INTO payment_conflicts (
                        raffle_id, number, conflicting_txid, existing_txid,
                        existing_buyer_name, conflicting_buyer_name, amount, notes
                    ) VALUES (
                        v_transaction.raffle_id,
                        v_number,
                        p_txid,
                        v_existing.efi_txid,
                        v_existing.buyer_name,
                        v_tx_buyer_name,
                        v_price_per_number,
                        'Conflito: número estava travado por outro txid ativo.'
                    );
                END IF;
            ELSE
                UPDATE reservations
                SET
                    status         = 'paid',
                    buyer_name     = COALESCE(NULLIF(v_tx_buyer_name, ''), buyer_name),
                    buyer_phone    = COALESCE(NULLIF(v_transaction.buyer_phone, ''), buyer_phone),
                    buyer_email    = COALESCE(NULLIF(v_transaction.buyer_email, ''), buyer_email),
                    payment_amount = CASE WHEN COALESCE(payment_amount, 0) > 0 THEN payment_amount ELSE v_price_per_number END,
                    payment_method = 'efi',
                    efi_txid       = p_txid,
                    expires_at     = NULL,
                    updated_at     = NOW()
                WHERE id = v_existing.id;

                v_updated_count := v_updated_count + 1;
            END IF;
        END LOOP;
    ELSE
        -- Fallback se numbers_json estiver vazio
        UPDATE reservations
        SET
            status         = 'paid',
            buyer_name     = COALESCE(NULLIF(v_tx_buyer_name, ''), buyer_name),
            payment_method = 'efi',
            expires_at     = NULL,
            updated_at     = NOW()
        WHERE efi_txid = p_txid
          AND status   <> 'paid';

        GET DIAGNOSTICS v_updated_count = ROW_COUNT;
    END IF;

    SELECT COUNT(*) INTO v_final_paid_cnt
    FROM reservations
    WHERE efi_txid = p_txid
      AND status   = 'paid';

    -- Nunca marcar CONCLUIDA em caso de pagamento parcial ou conflito: marcar INCONSISTENTE!
    IF COALESCE(array_length(v_conflicts, 1), 0) > 0
       OR (v_expected_count > 0 AND v_final_paid_cnt < v_expected_count)
       OR (v_expected_count = 0 AND v_final_paid_cnt = 0) THEN
        UPDATE efi_transactions
        SET
            status     = 'INCONSISTENTE',
            paid_at    = COALESCE(p_paid_at, paid_at, NOW()),
            updated_at = NOW()
        WHERE txid = p_txid;
    ELSE
        UPDATE efi_transactions
        SET
            status     = 'CONCLUIDA',
            paid_at    = COALESCE(p_paid_at, paid_at, NOW()),
            updated_at = NOW()
        WHERE txid = p_txid;
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'idempotent', false,
        'updated', v_updated_count,
        'confirmed_count', v_final_paid_cnt,
        'expected_count', v_expected_count,
        'all_confirmed', (
            COALESCE(array_length(v_conflicts, 1), 0) = 0
            AND ((v_expected_count = 0 AND v_final_paid_cnt > 0) OR (v_expected_count > 0 AND v_final_paid_cnt >= v_expected_count))
        ),
        'conflicts', to_jsonb(v_conflicts)
    );
END;
$$;

-- 11. CLEANUP SEGURO (EXPIRA APENAS SELEÇÕES TEMPORÁRIAS SEM TXID)
--     Reservas com efi_txid NUNCA são liberadas pelo relógio do banco: somente o servidor
--     chama release_verified_expired_pix() após consultar/cancelar na Efí.
CREATE FUNCTION expire_old_reservations()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_deleted_temp integer := 0;
BEGIN
    DELETE FROM reservations
    WHERE status = 'pending'
      AND efi_txid IS NULL
      AND expires_at IS NOT NULL
      AND expires_at < NOW();

    GET DIAGNOSTICS v_deleted_temp = ROW_COUNT;
    RETURN v_deleted_temp;
END;
$$;

CREATE FUNCTION delete_expired_reservations()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    RETURN expire_old_reservations();
END;
$$;

-- 11b. LIBERAÇÃO EXCLUSIVA PELO SERVIDOR APÓS VERIFICAÇÃO/REMOÇÃO NA EFÍ
CREATE FUNCTION release_verified_expired_pix(
    p_txid   text,
    p_delete boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_tx        efi_transactions%ROWTYPE;
    v_count     integer := 0;
    v_clean_tx  text := trim(COALESCE(p_txid, ''));
BEGIN
    IF v_clean_tx = '' THEN
        RETURN jsonb_build_object('released', 0, 'reason', 'invalid_txid');
    END IF;

    SELECT * INTO v_tx
    FROM efi_transactions
    WHERE txid = v_clean_tx
    FOR UPDATE;

    IF FOUND AND v_tx.status IN ('CONCLUIDA', 'INCONSISTENTE') THEN
        RETURN jsonb_build_object(
            'released', 0,
            'reason', CASE WHEN v_tx.status = 'INCONSISTENTE' THEN 'inconsistent_tx' ELSE 'already_concluida' END
        );
    END IF;

    PERFORM 1
    FROM reservations
    WHERE efi_txid = v_clean_tx
    ORDER BY number
    FOR UPDATE;

    PERFORM set_config('app.allow_verified_pix_release', 'true', true);

    IF p_delete THEN
        DELETE FROM reservations
        WHERE efi_txid = v_clean_tx
          AND status   = 'pending';
    ELSE
        UPDATE reservations
        SET
            status     = 'cancelled',
            updated_at = NOW()
        WHERE efi_txid = v_clean_tx
          AND status   = 'pending';
    END IF;

    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN jsonb_build_object('released', v_count, 'txid', v_clean_tx);
END;
$$;

-- 11c. RESERVA MANUAL ATÔMICA PELO ADMIN (COM LOCK CONTRA CONCORRÊNCIA ONLINE)
CREATE FUNCTION create_manual_reservation_atomic(
    p_raffle_id      uuid,
    p_buyer_name     text,
    p_buyer_phone    text,
    p_buyer_email    text,
    p_numbers        text[],
    p_status         text DEFAULT 'paid',
    p_payment_amount numeric DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_sorted_numbers text[];
    v_lock_key       bigint;
    v_total_numbers  integer;
    v_number         text;
    v_existing       reservations%ROWTYPE;
    v_taken          text[] := ARRAY[]::text[];
    v_expires_at     timestamptz;
    v_clean_buyer    text := trim(COALESCE(p_buyer_name, ''));
    v_final_status   text := CASE WHEN p_status = 'pending' THEN 'pending' ELSE 'paid' END;
BEGIN
    IF v_clean_buyer = '' THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_BUYER', 'message', 'Nome do comprador obrigatório.');
    END IF;

    SELECT total_numbers INTO v_total_numbers
    FROM raffles
    WHERE id = p_raffle_id
    FOR SHARE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'code', 'RAFFLE_NOT_FOUND', 'message', 'Rifa não encontrada.');
    END IF;

    SELECT ARRAY(
        SELECT DISTINCT normalize_raffle_number(n, v_total_numbers)
        FROM unnest(p_numbers) AS n
        WHERE normalize_raffle_number(n, v_total_numbers) IS NOT NULL
        ORDER BY 1
    ) INTO v_sorted_numbers;

    IF v_sorted_numbers IS NULL OR array_length(v_sorted_numbers, 1) IS NULL THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_NUMBERS', 'message', 'Nenhum número válido para a grade desta rifa.');
    END IF;

    FOR v_lock_key IN
        SELECT DISTINCT hashtextextended(p_raffle_id::text || '|' || n, 0) AS lk
        FROM unnest(v_sorted_numbers) AS n
        ORDER BY lk
    LOOP
        PERFORM pg_advisory_xact_lock(v_lock_key);
    END LOOP;

    FOREACH v_number IN ARRAY v_sorted_numbers LOOP
        SELECT * INTO v_existing
        FROM reservations
        WHERE raffle_id = p_raffle_id
          AND number    = v_number
        FOR UPDATE;

        IF FOUND THEN
            IF v_existing.status = 'paid'
               OR (
                   v_existing.status = 'pending'
                   AND (
                       v_existing.efi_txid IS NOT NULL
                       OR v_existing.expires_at IS NULL
                       OR v_existing.expires_at > NOW()
                   )
               ) THEN
                v_taken := array_append(v_taken, v_number);
            END IF;
        END IF;
    END LOOP;

    IF array_length(v_taken, 1) > 0 THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'NUMBERS_TAKEN',
            'taken', v_taken,
            'message', 'Os seguintes números já estão ocupados: ' || array_to_string(v_taken, ', ')
        );
    END IF;

    v_expires_at := CASE WHEN v_final_status = 'pending' THEN NOW() + INTERVAL '24 hours' ELSE NULL END;

    FOREACH v_number IN ARRAY v_sorted_numbers LOOP
        INSERT INTO reservations (
            raffle_id, number, session_id, buyer_name, buyer_phone, buyer_email,
            status, payment_method, payment_amount, efi_txid, expires_at,
            created_at, updated_at
        ) VALUES (
            p_raffle_id, v_number, NULL, v_clean_buyer,
            COALESCE(p_buyer_phone, ''), NULLIF(trim(COALESCE(p_buyer_email, '')), ''),
            v_final_status, 'manual', COALESCE(p_payment_amount, 0), NULL, v_expires_at,
            NOW(), NOW()
        )
        ON CONFLICT (raffle_id, number) DO UPDATE SET
            session_id     = NULL,
            buyer_name     = EXCLUDED.buyer_name,
            buyer_phone    = EXCLUDED.buyer_phone,
            buyer_email    = EXCLUDED.buyer_email,
            status         = EXCLUDED.status,
            payment_method = 'manual',
            payment_amount = EXCLUDED.payment_amount,
            efi_txid       = NULL,
            expires_at     = EXCLUDED.expires_at,
            updated_at     = NOW()
        WHERE reservations.status <> 'paid'
          AND NOT (reservations.status = 'pending' AND reservations.efi_txid IS NOT NULL);
    END LOOP;

    RETURN jsonb_build_object('success', true, 'numbers', v_sorted_numbers);
END;
$$;

-- 11d. EXCLUSÃO / RESET COMPLETO DE SORTEIO PELO ADMIN (SERVICE_ROLE ONLY)
CREATE FUNCTION admin_reset_raffle(p_raffle_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_deleted integer := 0;
BEGIN
    PERFORM set_config('app.allow_paid_delete', 'true', true);
    PERFORM set_config('app.allow_verified_pix_release', 'true', true);

    DELETE FROM payment_conflicts WHERE raffle_id = p_raffle_id;
    DELETE FROM efi_transactions  WHERE raffle_id = p_raffle_id;
    DELETE FROM reservations      WHERE raffle_id = p_raffle_id;

    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    RETURN v_deleted;
END;
$$;

CREATE FUNCTION admin_delete_raffle(p_raffle_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    PERFORM set_config('app.allow_paid_delete', 'true', true);
    PERFORM set_config('app.allow_verified_pix_release', 'true', true);

    DELETE FROM payment_conflicts WHERE raffle_id = p_raffle_id;
    DELETE FROM efi_transactions  WHERE raffle_id = p_raffle_id;
    DELETE FROM reservations      WHERE raffle_id = p_raffle_id;
    DELETE FROM raffles           WHERE id        = p_raffle_id;

    RETURN FOUND;
END;
$$;

-- 11e. CONFIRMAÇÃO MANUAL ATÔMICA PELO ADMIN (COM LOCK FOR UPDATE)
CREATE FUNCTION admin_confirm_manual_payment(
    p_id     uuid,
    p_amount numeric DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_res    reservations%ROWTYPE;
    v_price  numeric := 0;
BEGIN
    SELECT * INTO v_res
    FROM reservations
    WHERE id = p_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'code', 'NOT_FOUND', 'message', 'Reserva não encontrada.');
    END IF;

    IF v_res.status = 'paid' THEN
        RETURN jsonb_build_object('success', true, 'already_paid', true);
    END IF;

    v_price := COALESCE(p_amount, NULLIF(v_res.payment_amount, 0));
    IF v_price IS NULL OR v_price <= 0 THEN
        SELECT COALESCE(price_per_number, 0) INTO v_price
        FROM raffles
        WHERE id = v_res.raffle_id;
    END IF;

    UPDATE reservations
    SET
        status         = 'paid',
        payment_amount = COALESCE(v_price, 0),
        expires_at     = NULL,
        updated_at     = NOW()
    WHERE id = p_id;

    RETURN jsonb_build_object('success', true, 'already_paid', false);
END;
$$;

-- 11f. LEASE DISTRIBUÍDO POR TXID PARA WEBHOOKS MULTI-INSTÂNCIA
CREATE FUNCTION claim_efi_txid_processing(
    p_txid          text,
    p_lease_seconds integer DEFAULT 20
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_clean_tx       text := trim(COALESCE(p_txid, ''));
    v_tx             efi_transactions%ROWTYPE;
    v_expected_cnt   integer := 0;
    v_paid_cnt       integer := 0;
    v_lease_until    timestamptz := NOW() + (GREATEST(COALESCE(p_lease_seconds, 20), 5) || ' seconds')::interval;
    v_claimed        text;
BEGIN
    IF v_clean_tx = '' THEN
        RETURN jsonb_build_object('claimed', false, 'already_concluida', false);
    END IF;

    SELECT * INTO v_tx
    FROM efi_transactions
    WHERE txid = v_clean_tx;

    IF FOUND AND v_tx.status = 'CONCLUIDA' THEN
        IF v_tx.numbers_json IS NOT NULL AND v_tx.numbers_json <> '' THEN
            BEGIN
                SELECT jsonb_array_length(v_tx.numbers_json::jsonb) INTO v_expected_cnt;
            EXCEPTION WHEN OTHERS THEN
                v_expected_cnt := 0;
            END;
        END IF;

        SELECT COUNT(*) INTO v_paid_cnt
        FROM reservations
        WHERE efi_txid = v_clean_tx
          AND status   = 'paid';

        IF v_expected_cnt > 0 AND v_paid_cnt >= v_expected_cnt THEN
            RETURN jsonb_build_object('claimed', false, 'already_concluida', true);
        END IF;
    END IF;

    INSERT INTO efi_txid_locks (txid, locked_until, updated_at)
    VALUES (v_clean_tx, v_lease_until, NOW())
    ON CONFLICT (txid) DO UPDATE SET
        locked_until = EXCLUDED.locked_until,
        updated_at   = NOW()
    WHERE efi_txid_locks.locked_until < NOW()
    RETURNING txid INTO v_claimed;

    RETURN jsonb_build_object(
        'claimed', (v_claimed IS NOT NULL),
        'already_concluida', false
    );
END;
$$;

CREATE FUNCTION release_efi_txid_processing(p_txid text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    UPDATE efi_txid_locks
    SET
        locked_until = NOW() - INTERVAL '1 second',
        updated_at   = NOW()
    WHERE txid = trim(COALESCE(p_txid, ''));
END;
$$;

-- 12. AUTO-FINALIZAÇÃO SEGURA DA RIFA (VERIFICAÇÃO REAL NO SERVIDOR)
CREATE FUNCTION auto_finish_raffle_if_complete(p_raffle_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_raffle     raffles%ROWTYPE;
    v_paid_count integer := 0;
BEGIN
    SELECT * INTO v_raffle
    FROM raffles
    WHERE id = p_raffle_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('finished', false, 'reason', 'not_found');
    END IF;

    IF v_raffle.status = 'finished' THEN
        RETURN jsonb_build_object('finished', true, 'already', true);
    END IF;

    IF v_raffle.status <> 'active' OR COALESCE(v_raffle.total_numbers, 0) <= 0 THEN
        RETURN jsonb_build_object('finished', false, 'reason', 'not_active');
    END IF;

    SELECT COUNT(DISTINCT number) INTO v_paid_count
    FROM reservations
    WHERE raffle_id = p_raffle_id
      AND status    = 'paid';

    IF v_paid_count >= v_raffle.total_numbers THEN
        UPDATE raffles
        SET status = 'finished', updated_at = NOW()
        WHERE id = p_raffle_id;

        RETURN jsonb_build_object('finished', true, 'paid_count', v_paid_count);
    END IF;

    RETURN jsonb_build_object('finished', false, 'paid_count', v_paid_count, 'total', v_raffle.total_numbers);
END;
$$;

-- 13. ROW LEVEL SECURITY (RLS) E PERMISSÕES RESTRITAS
--     IMPORTANTE: Exige SUPABASE_SERVICE_ROLE_KEY configurada nas rotas /api/* da Vercel!
ALTER TABLE raffles ENABLE ROW LEVEL SECURITY;
ALTER TABLE reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE efi_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE winner_photos ENABLE ROW LEVEL SECURITY;
ALTER TABLE system_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_conflicts ENABLE ROW LEVEL SECURITY;
ALTER TABLE efi_txid_locks ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
    pol record;
BEGIN
    FOR pol IN
        SELECT policyname, tablename
        FROM pg_policies
        WHERE schemaname = 'public'
          AND tablename IN ('raffles', 'reservations', 'efi_transactions', 'winner_photos', 'system_settings', 'payment_conflicts', 'efi_txid_locks')
    LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON %I', pol.policyname, pol.tablename);
    END LOOP;
END $$;

-- Leitura pública controlada (grade, sorteios públicos, ganhadores, modo manutenção)
CREATE POLICY "public_read_raffles"       ON raffles       FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "public_read_reservations"  ON reservations  FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "public_read_winner_photos" ON winner_photos FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "public_read_settings"      ON system_settings FOR SELECT TO anon, authenticated USING (true);

-- Escritas administrativas e financeiras apenas via service_role (backend Vercel)
CREATE POLICY "service_all_raffles"           ON raffles           FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY "service_all_reservations"      ON reservations      FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY "service_all_efi_transactions"  ON efi_transactions  FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY "service_all_winner_photos"     ON winner_photos     FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY "service_all_system_settings"   ON system_settings   FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY "service_all_payment_conflicts" ON payment_conflicts FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY "service_all_efi_txid_locks"    ON efi_txid_locks    FOR ALL TO service_role USING (true) WITH CHECK (true);

-- Permissões de RPCs: restringir funções críticas apenas ao servidor (service_role)
REVOKE ALL ON FUNCTION lock_numbers_for_pix(uuid, text[], text, text, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION lock_numbers_for_pix(uuid, text[], text, text, text, text, integer) TO service_role;

REVOKE ALL ON FUNCTION finalize_pix_charge_lock(text, uuid, numeric, text, text, text, text, text, text, text, text[], timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION finalize_pix_charge_lock(text, uuid, numeric, text, text, text, text, text, text, text, text[], timestamptz) TO service_role;

REVOKE ALL ON FUNCTION release_pix_lock(uuid, text[], text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION release_pix_lock(uuid, text[], text) TO service_role;

REVOKE ALL ON FUNCTION confirm_efi_payment(text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION confirm_efi_payment(text, timestamptz) TO service_role;

REVOKE ALL ON FUNCTION release_verified_expired_pix(text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION release_verified_expired_pix(text, boolean) TO service_role;

REVOKE ALL ON FUNCTION create_manual_reservation_atomic(uuid, text, text, text, text[], text, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION create_manual_reservation_atomic(uuid, text, text, text, text[], text, numeric) TO service_role;

REVOKE ALL ON FUNCTION admin_reset_raffle(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION admin_reset_raffle(uuid) TO service_role;

REVOKE ALL ON FUNCTION admin_delete_raffle(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION admin_delete_raffle(uuid) TO service_role;

REVOKE ALL ON FUNCTION admin_confirm_manual_payment(uuid, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION admin_confirm_manual_payment(uuid, numeric) TO service_role;

REVOKE ALL ON FUNCTION claim_efi_txid_processing(text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION claim_efi_txid_processing(text, integer) TO service_role;

REVOKE ALL ON FUNCTION release_efi_txid_processing(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION release_efi_txid_processing(text) TO service_role;

-- Funções administrativas legadas (caso existam, independente da assinatura): tirar de anon/public
DO $$
DECLARE
    fn record;
BEGIN
    FOR fn IN
        SELECT p.oid::regprocedure AS sig
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname IN ('admin_force_delete_reservations', 'reset_raffle_numbers')
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', fn.sig);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn.sig);
    END LOOP;
END $$;

-- Funções públicas seguras usadas pelo frontend do comprador
GRANT EXECUTE ON FUNCTION reserve_number_atomic(uuid, text, text, integer) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION release_session_number(uuid, text, text) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION release_session_selections(uuid, text) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION expire_old_reservations() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION delete_expired_reservations() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auto_finish_raffle_if_complete(uuid) TO anon, authenticated, service_role;
