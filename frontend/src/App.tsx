import { useEffect, useState } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { getMe } from './api/auth';
import LoginPage from './pages/LoginPage';
import OTPPage from './pages/OTPPage';
import WelcomePage from './pages/WelcomePage';

type AuthState = 'loading' | 'unauthenticated' | 'authenticated';

export default function App() {
  const [authState, setAuthState] = useState<AuthState>('loading');
  const [pendingEmail, setPendingEmail] = useState<string>(() => {
    return sessionStorage.getItem('pending_email') ?? '';
  });

  useEffect(() => {
    getMe().then((user) => {
      setAuthState(user ? 'authenticated' : 'unauthenticated');
    });
  }, []);

  function handleEmailSent(email: string, _expiresAt: string) {
    setPendingEmail(email);
    sessionStorage.setItem('pending_email', email);
  }

  function handleAuthenticated() {
    sessionStorage.removeItem('pending_email');
    setPendingEmail('');
    setAuthState('authenticated');
  }

  function handleLogout() {
    sessionStorage.removeItem('pending_email');
    setPendingEmail('');
    setAuthState('unauthenticated');
  }

  if (authState === 'loading') {
    return (
      <div className="page">
        <div className="spinner spinner--dark" style={{ width: 32, height: 32, borderWidth: 3 }} />
      </div>
    );
  }

  return (
    <BrowserRouter>
      <Routes>
        <Route
          path="/"
          element={
            authState === 'authenticated'
              ? <Navigate to="/welcome" replace />
              : <LoginPage onEmailSent={handleEmailSent} />
          }
        />
        <Route
          path="/otp"
          element={
            authState === 'authenticated'
              ? <Navigate to="/welcome" replace />
              : !pendingEmail
              ? <Navigate to="/" replace />
              : <OTPPage email={pendingEmail} onAuthenticated={handleAuthenticated} onBack={() => setPendingEmail('')} />
          }
        />
        <Route
          path="/welcome"
          element={
            authState !== 'authenticated'
              ? <Navigate to="/" replace />
              : <WelcomePage onLogout={handleLogout} />
          }
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}
