-- =========================================================================
-- PLANCK.AI: Supabase Authentication, Minute Ledger & Subscriptions Schema
-- Run this in your Supabase SQL Editor (Dashboard -> SQL Editor -> New Query)
-- =========================================================================

-- 1. Profiles Table (Mirrors auth.users)
CREATE TABLE IF NOT EXISTS public.profiles (
    id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    email TEXT,
    full_name TEXT,
    avatar_url TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 2. User Subscriptions & Minutes Ledger
CREATE TABLE IF NOT EXISTS public.user_subscriptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE UNIQUE,
    plan_tier TEXT NOT NULL DEFAULT 'free',          -- 'free', 'starter' (300m), 'pro' (500m), 'elite' (700m)
    minutes_balance INTEGER NOT NULL DEFAULT 15,       -- Starts with 15 Free Trial Minutes
    total_minutes_granted INTEGER NOT NULL DEFAULT 15,
    cycle_start_date TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '30 days'),
    is_active BOOLEAN NOT NULL DEFAULT true,
    stripe_customer_id TEXT,
    stripe_subscription_id TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 3. Credit Transactions Audit Trail (Usage & Top-Ups)
CREATE TABLE IF NOT EXISTS public.credit_transactions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    amount_minutes INTEGER NOT NULL,                   -- e.g. +15 (signup), -3 (interview), +300 (purchase)
    balance_after INTEGER,
    transaction_type TEXT NOT NULL,                    -- 'signup_bonus', 'usage_interview', 'usage_recruiter', 'top_up', 'monthly_renewal', 'expired'
    session_id TEXT,
    description TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 4. Enable Row Level Security (RLS)
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.credit_transactions ENABLE ROW LEVEL SECURITY;

-- 5. Row Level Security Policies
-- Users can only read their own profile
CREATE POLICY "Users can view own profile" 
    ON public.profiles FOR SELECT 
    USING (auth.uid() = id);

CREATE POLICY "Users can update own profile" 
    ON public.profiles FOR UPDATE 
    USING (auth.uid() = id);

-- Users can only read their own subscription / minutes
CREATE POLICY "Users can view own subscription" 
    ON public.user_subscriptions FOR SELECT 
    USING (auth.uid() = user_id);

-- Users can view their own credit transaction history
CREATE POLICY "Users can view own credit transactions" 
    ON public.credit_transactions FOR SELECT 
    USING (auth.uid() = user_id);

-- 6. Automatic User Creation Trigger
-- When a user signs in via Google or Email for the first time, automatically initialize their profile and give 15 free trial minutes!
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
BEGIN
    -- 1. Insert Profile
    INSERT INTO public.profiles (id, email, full_name, avatar_url)
    VALUES (
        NEW.id,
        NEW.email,
        COALESCE(NEW.raw_user_meta_data->>'full_name', NEW.raw_user_meta_data->>'name', ''),
        COALESCE(NEW.raw_user_meta_data->>'avatar_url', NEW.raw_user_meta_data->>'picture', '')
    )
    ON CONFLICT (id) DO NOTHING;

    -- 2. Insert Free Trial Subscription (15 Minutes, 30 days valid)
    INSERT INTO public.user_subscriptions (user_id, plan_tier, minutes_balance, total_minutes_granted, expires_at)
    VALUES (
        NEW.id,
        'free',
        15,
        15,
        (NOW() + INTERVAL '30 days')
    )
    ON CONFLICT (user_id) DO NOTHING;

    -- 3. Log initial credit transaction
    INSERT INTO public.credit_transactions (user_id, amount_minutes, balance_after, transaction_type, description)
    VALUES (
        NEW.id,
        15,
        15,
        'signup_bonus',
        'Welcome Free Trial: 15 free interview minutes'
    );

    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- Attach trigger to auth.users
DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
    AFTER INSERT ON auth.users
    FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();
