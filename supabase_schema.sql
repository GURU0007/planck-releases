-- =========================================================================
-- PLANCK.AI: Supabase Authentication, Minute Ledger & Subscriptions Schema
-- 20 Free Trial Minutes Total (10m Interview + 10m Recruiter across 2 services)
-- =========================================================================

-- 1. Profiles Table (Mirrors auth.users)
CREATE TABLE IF NOT EXISTS public.profiles (
    id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    email TEXT,
    full_name TEXT,
    avatar_url TEXT,
    resume_context TEXT,
    compressed_profile TEXT,
    target_role TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Persist full candidate resume & distilled career profile outside Auth JWT cookies
ALTER TABLE public.profiles
    ADD COLUMN IF NOT EXISTS resume_context TEXT,
    ADD COLUMN IF NOT EXISTS compressed_profile TEXT,
    ADD COLUMN IF NOT EXISTS target_role TEXT;

-- 2. User Subscriptions & Minutes Ledger
CREATE TABLE IF NOT EXISTS public.user_subscriptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE UNIQUE,
    plan_tier TEXT NOT NULL DEFAULT 'free',             -- 'free', 'starter' (300m), 'pro' (500m), 'elite' (700m)
    minutes_balance INTEGER NOT NULL DEFAULT 20,          -- 20 Total Free Trial Minutes
    minutes_interview INTEGER NOT NULL DEFAULT 10,        -- 10 Mins for Video/Stealth Interview Copilot
    minutes_recruiter INTEGER NOT NULL DEFAULT 10,        -- 10 Mins for Phone Screen Copilot
    minutes_practice INTEGER NOT NULL DEFAULT 0,          -- Deprecated / 0
    total_minutes_granted INTEGER NOT NULL DEFAULT 20,
    cycle_start_date TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '30 days'),
    is_active BOOLEAN NOT NULL DEFAULT true,
    stripe_customer_id TEXT,
    stripe_subscription_id TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Add category columns if table already existed
ALTER TABLE public.user_subscriptions 
    ADD COLUMN IF NOT EXISTS minutes_interview INTEGER DEFAULT 10,
    ADD COLUMN IF NOT EXISTS minutes_recruiter INTEGER DEFAULT 10,
    ADD COLUMN IF NOT EXISTS minutes_practice INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS dodo_customer_id TEXT,
    ADD COLUMN IF NOT EXISTS dodo_subscription_id TEXT,
    ADD COLUMN IF NOT EXISTS dodo_payment_id TEXT;

-- Update existing free accounts to 20 minutes across 2 services
UPDATE public.user_subscriptions 
SET minutes_balance = 20,
    total_minutes_granted = 20,
    minutes_interview = 10,
    minutes_recruiter = 10,
    minutes_practice = 0
WHERE plan_tier = 'free';

-- 3. Credit Transactions Audit Trail (Usage & Top-Ups)
CREATE TABLE IF NOT EXISTS public.credit_transactions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    amount_minutes INTEGER NOT NULL,
    balance_after INTEGER,
    category TEXT,                                     -- 'interview', 'recruiter'
    transaction_type TEXT NOT NULL,                    -- 'signup_bonus', 'usage_interview', 'usage_recruiter', 'top_up'
    session_id TEXT,
    description TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE public.credit_transactions
    ADD COLUMN IF NOT EXISTS category TEXT;

-- 4. Enable Row Level Security (RLS)
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.credit_transactions ENABLE ROW LEVEL SECURITY;

-- 5. Row Level Security Policies
CREATE POLICY "Users can view own profile" 
    ON public.profiles FOR SELECT USING (auth.uid() = id);

CREATE POLICY "Users can update own profile" 
    ON public.profiles FOR UPDATE USING (auth.uid() = id);

CREATE POLICY "Users can view own subscription" 
    ON public.user_subscriptions FOR SELECT USING (auth.uid() = user_id);

CREATE POLICY "Users can view own credit transactions" 
    ON public.credit_transactions FOR SELECT USING (auth.uid() = user_id);

-- 6. Permissions
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON TABLE public.profiles TO anon, authenticated, service_role;
GRANT ALL ON TABLE public.user_subscriptions TO anon, authenticated, service_role;
GRANT ALL ON TABLE public.credit_transactions TO anon, authenticated, service_role;

-- 7. Automatic User Creation Trigger: 20 Free Trial Minutes (10m Interview + 10m Recruiter)
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
BEGIN
    INSERT INTO public.profiles (id, email, full_name, avatar_url)
    VALUES (
        NEW.id,
        NEW.email,
        COALESCE(NEW.raw_user_meta_data->>'full_name', NEW.raw_user_meta_data->>'name', ''),
        COALESCE(NEW.raw_user_meta_data->>'avatar_url', NEW.raw_user_meta_data->>'picture', '')
    )
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.user_subscriptions (
        user_id, plan_tier, minutes_balance, minutes_interview, minutes_recruiter, minutes_practice, total_minutes_granted, expires_at
    )
    VALUES (
        NEW.id,
        'free',
        20,
        10,
        10,
        0,
        20,
        (NOW() + INTERVAL '30 days')
    )
    ON CONFLICT (user_id) DO UPDATE SET
        minutes_balance = 20,
        minutes_interview = 10,
        minutes_recruiter = 10,
        minutes_practice = 0,
        total_minutes_granted = 20;

    INSERT INTO public.credit_transactions (user_id, amount_minutes, balance_after, transaction_type, description)
    VALUES (
        NEW.id,
        20,
        20,
        'signup_bonus',
        'Welcome Free Trial: 20 free minutes (10m Interview + 10m Recruiter)'
    );

    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
    AFTER INSERT ON auth.users
    FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();
