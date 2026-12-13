import { useState, useEffect } from 'react';
import LoginPage from './pages/LoginPage.jsx';
import DoctorDashboard from './pages/DoctorDashboard.jsx';
import PatientDashboard from './pages/PatientDashboard.jsx';
import HospitalDashboard from './pages/HospitalDashboard.jsx';

export default function App() {
  const [user, setUser] = useState(null);
  const [profile, setProfile] = useState(null);
  const [loading, setLoading] = useState(true);
  const [appearance, setAppearance] = useState(() => {
    try { return localStorage.getItem('mediscribe.appearance') || 'system'; } catch { return 'system'; }
  });

  useEffect(() => {
    try { localStorage.setItem('mediscribe.appearance', appearance); } catch { }
    const root = document.documentElement;
    const media = window.matchMedia?.('(prefers-color-scheme: dark)');
    const apply = () => root.classList.toggle('dark', appearance === 'dark' ||
      (appearance === 'system' && Boolean(media?.matches)));
    apply();
    media?.addEventListener?.('change', apply);
    const onStorage = (event) => {
      if (event.key === 'mediscribe.appearance' && event.newValue) {
        setAppearance(event.newValue);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      media?.removeEventListener?.('change', apply);
      window.removeEventListener('storage', onStorage);
    };
  }, [appearance]);

  // Restore session on initial load or page refresh
  async function checkSession() {
    try {
      const res = await fetch('/api/auth/me', {
        credentials: 'include'
      });
      if (res.ok) {
        const data = await res.json();
        setUser(data.user);
        setProfile(data.profile);
      } else {
        setUser(null);
        setProfile(null);
      }
    } catch (_) {
      setUser(null);
      setProfile(null);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    checkSession();
  }, []);

  async function handleLogout() {
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'include'
      });
    } catch (_) {
      // Best-effort logout
    }
    setUser(null);
    setProfile(null);
  }

  function handleLoginSuccess(authenticatedUser) {
    // Re-fetch full user profile including affiliations or medical metadata
    checkSession();
  }

  // Display initial loading indicator while verifying cookie session
  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50">
        <div className="flex flex-col items-center gap-3">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-blue-600 border-t-transparent"></div>
          <p className="text-sm font-medium text-slate-600">Verifying MediScribe AI session...</p>
        </div>
      </div>
    );
  }

  // If unauthenticated, show the Login Page
  if (!user) {
    return <LoginPage onLoginSuccess={handleLoginSuccess} appearance={appearance} onAppearanceChange={setAppearance} />;
  }

  // Render role-specific dashboard based strictly on database-authenticated role
  switch (user.role) {
    case 'doctor':
      return <DoctorDashboard user={user} profile={profile} onLogout={handleLogout} appearance={appearance} onAppearanceChange={setAppearance} />;
    case 'patient':
      return <PatientDashboard user={user} profile={profile} onLogout={handleLogout} appearance={appearance} onAppearanceChange={setAppearance} />;
    case 'hospital_admin':
      return <HospitalDashboard user={user} profile={profile} onLogout={handleLogout} appearance={appearance} onAppearanceChange={setAppearance} />;
    default:
      return (
        <div className="min-h-screen flex flex-col items-center justify-center p-4 bg-slate-50">
          <div className="bg-white p-6 rounded-xl border border-red-200 text-center max-w-md shadow-sm">
            <h2 className="text-lg font-bold text-red-700">Unknown Role</h2>
            <p className="text-sm text-slate-600 mt-2">
              Your account has an unrecognized role ({user.role}). Please contact your system administrator.
            </p>
            <button
              onClick={handleLogout}
              className="mt-4 px-4 py-2 bg-slate-800 text-white rounded-lg text-sm font-semibold hover:bg-slate-900"
            >
              Sign Out
            </button>
          </div>
        </div>
      );
  }
}
