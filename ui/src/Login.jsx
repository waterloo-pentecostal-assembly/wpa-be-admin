import React, { useEffect, useState } from 'react';
import { useAuth } from './contexts/AuthContext';
import { useNavigate } from 'react-router-dom';
import { KeyRound, Lock, Loader2, Mail, AlertCircle } from 'lucide-react';
import logo from './assets/logo.png';

const RESEND_SECONDS = 60;

// A Firebase callable error's message, which the sign-in functions write for
// people; anything else gets a generic message.
const messageOf = (err) => {
    const message = err?.message ?? '';
    if (err?.code?.startsWith?.('functions/') && message && message !== 'internal') return message;
    return 'Something went wrong. Please try again.';
};

/**
 * Sign in with a 6-digit code emailed to admins (the same way as the app).
 * Only admins get a code; the page doesn't say whether an email is an admin.
 * "Use a password instead" stays until codes can be emailed in prod.
 */
export default function Login() {
    const [step, setStep] = useState('email'); // 'email' | 'code' | 'password'
    const [email, setEmail] = useState('');
    const [code, setCode] = useState('');
    const [password, setPassword] = useState('');
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(false);
    const [resendIn, setResendIn] = useState(0);
    const { sendCode, loginWithCode, login } = useAuth();
    const navigate = useNavigate();

    useEffect(() => {
        if (resendIn <= 0) return undefined;
        const timer = setTimeout(() => setResendIn((s) => s - 1), 1000);
        return () => clearTimeout(timer);
    }, [resendIn]);

    async function run(action) {
        try {
            setError('');
            setLoading(true);
            await action();
        } catch (err) {
            setError(messageOf(err));
            console.error(err);
        } finally {
            setLoading(false);
        }
    }

    const requestCode = () => run(async () => {
        await sendCode(email.trim());
        setCode('');
        setStep('code');
        setResendIn(RESEND_SECONDS);
    });

    const submitCode = (value = code) => run(async () => {
        try {
            await loginWithCode(email.trim(), value);
            navigate('/');
        } catch (err) {
            setCode('');
            throw err;
        }
    });

    const submitPassword = () => run(async () => {
        try {
            await login(email.trim(), password);
        } catch (err) {
            console.error(err);
            throw Object.assign(new Error('Invalid email or password'), { code: 'functions/password' });
        }
        navigate('/');
    });

    function handleSubmit(e) {
        e.preventDefault();
        if (step === 'email') requestCode();
        else if (step === 'code') submitCode();
        else submitPassword();
    }

    return (
        <div className="min-h-screen bg-gradient-to-b from-ink to-ink-700 flex flex-col justify-center items-center py-12 px-4 sm:px-6 lg:px-8">
            <div className="max-w-md w-full">
                <div className="flex flex-col items-center mb-8">
                    <img src={logo} alt="WPA" className="h-16 w-auto mb-6" />
                    <p className="text-xs font-bold tracking-[0.2em] uppercase text-brand-300">
                        Bible Engagement App
                    </p>
                    <h2 className="mt-2 text-center text-2xl font-bold text-white">
                        Sign in to Admin Console
                    </h2>
                    <p className="mt-2 text-center text-sm text-white/60">
                        Authorized personnel only
                    </p>
                </div>

                <div className="bg-white py-8 px-6 sm:px-10 rounded-2xl shadow-2xl">
                    <form className="space-y-5" onSubmit={handleSubmit}>
                        {error && (
                            <div className="alert alert-error">
                                <AlertCircle size={18} className="shrink-0 mt-0.5" />
                                <p>{error}</p>
                            </div>
                        )}

                        {step === 'code' ? (
                            <>
                                <p className="text-sm text-gray-600">
                                    If <span className="font-semibold">{email.trim()}</span> is an admin account, we
                                    sent it a 6-digit code. It expires in 10 minutes.
                                </p>
                                <div>
                                    <label htmlFor="code" className="label">Code</label>
                                    <div className="relative">
                                        <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                                            <KeyRound className="h-4 w-4 text-gray-400" aria-hidden="true" />
                                        </div>
                                        <input
                                            id="code"
                                            name="code"
                                            inputMode="numeric"
                                            autoComplete="one-time-code"
                                            autoFocus
                                            required
                                            maxLength={6}
                                            value={code}
                                            onChange={(e) => {
                                                const value = e.target.value.replace(/\D/g, '').slice(0, 6);
                                                setCode(value);
                                                if (value.length === 6 && !loading) submitCode(value);
                                            }}
                                            className="input pl-9 py-2.5 tracking-[0.5em] font-semibold"
                                            placeholder="••••••"
                                        />
                                    </div>
                                </div>
                            </>
                        ) : (
                            <div>
                                <label htmlFor="email" className="label">
                                    Email address
                                </label>
                                <div className="relative">
                                    <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                                        <Mail className="h-4 w-4 text-gray-400" aria-hidden="true" />
                                    </div>
                                    <input
                                        id="email"
                                        name="email"
                                        type="email"
                                        autoComplete="email"
                                        required
                                        value={email}
                                        onChange={(e) => setEmail(e.target.value)}
                                        className="input pl-9 py-2.5"
                                        placeholder="you@example.com"
                                    />
                                </div>
                            </div>
                        )}

                        {step === 'password' && (
                            <div>
                                <label htmlFor="password" className="label">
                                    Password
                                </label>
                                <div className="relative">
                                    <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                                        <Lock className="h-4 w-4 text-gray-400" aria-hidden="true" />
                                    </div>
                                    <input
                                        id="password"
                                        name="password"
                                        type="password"
                                        autoComplete="current-password"
                                        required
                                        value={password}
                                        onChange={(e) => setPassword(e.target.value)}
                                        className="input pl-9 py-2.5"
                                        placeholder="••••••••"
                                    />
                                </div>
                            </div>
                        )}

                        <button
                            type="submit"
                            disabled={loading || (step === 'code' && code.length !== 6)}
                            className="btn btn-primary w-full py-2.5"
                        >
                            {loading
                                ? <Loader2 className="animate-spin h-5 w-5" />
                                : step === 'email' ? 'Email me a code' : 'Sign in'}
                        </button>

                        <div className="flex flex-wrap justify-center gap-x-4 gap-y-1 text-sm">
                            {step === 'code' && (
                                <>
                                    <button
                                        type="button"
                                        className="text-brand-700 hover:underline disabled:text-gray-400 disabled:no-underline"
                                        disabled={loading || resendIn > 0}
                                        onClick={requestCode}
                                    >
                                        {resendIn > 0 ? `Resend code in ${resendIn}s` : 'Resend code'}
                                    </button>
                                    <button type="button" className="text-brand-700 hover:underline" onClick={() => { setStep('email'); setError(''); }}>
                                        Use a different email
                                    </button>
                                </>
                            )}
                            {step === 'password' ? (
                                <button type="button" className="text-brand-700 hover:underline" onClick={() => { setStep('email'); setError(''); }}>
                                    Email me a code instead
                                </button>
                            ) : (
                                <button type="button" className="text-gray-500 hover:underline" onClick={() => { setStep('password'); setError(''); }}>
                                    Use a password instead
                                </button>
                            )}
                        </div>
                        {step === 'code' && (
                            <p className="text-center text-xs text-gray-500">
                                Can&apos;t find it? Check your spam or junk folder.
                            </p>
                        )}
                    </form>
                </div>
            </div>
        </div>
    );
}
