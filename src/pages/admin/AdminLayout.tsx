import { Suspense, useEffect, useState } from 'react';
import { NavLink, Outlet, Link, useLocation } from 'react-router-dom';
import { LayoutDashboard, Package, ShoppingCart, Star, BadgePercent, BookOpen, MessageCircle, LogOut, Store, ShieldAlert, RotateCcw, Users, Settings, Eye, Menu, X } from 'lucide-react';
import { adminApi } from '../../lib/api';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { inputCls, btnPrimary } from './ui';
import Seo from '../../components/Seo';

const nav = [
  { to: '/admin', label: 'Dashboard', icon: LayoutDashboard, end: true, adminOnly: true },
  { to: '/admin/products', label: 'Products', icon: Package, adminOnly: true },
  { to: '/admin/orders', label: 'Orders & Customers', icon: ShoppingCart, adminOnly: false },
  { to: '/admin/reviews', label: 'Reviews', icon: Star, adminOnly: false },
  { to: '/admin/recovery', label: 'Recovery & Subscriptions', icon: RotateCcw, adminOnly: false },
  { to: '/admin/offers', label: 'Offers & Announcements', icon: BadgePercent, adminOnly: true },
  { to: '/admin/blog', label: 'Blog', icon: BookOpen, adminOnly: true },
  { to: '/admin/whatsapp', label: 'WhatsApp Broadcast', icon: MessageCircle, adminOnly: true },
  { to: '/admin/users', label: 'Team & Users', icon: Users, adminOnly: true },
  { to: '/admin/settings', label: 'Settings', icon: Settings, adminOnly: true },
];

// Live + total store visitors, refreshed every 15s while the admin is open
function VisitorCounter() {
  const [stats, setStats] = useState<{ live: number; total: number; today: number } | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () => adminApi.visitors().then((s) => alive && setStats(s)).catch(() => {});
    load();
    const timer = window.setInterval(load, 15_000);
    return () => { alive = false; window.clearInterval(timer); };
  }, []);

  const fmt = (n?: number) => (n ?? 0).toLocaleString('en-IN');
  return (
    <div
      className="mx-3 mt-3 rounded-2xl bg-cream/10 px-4 py-3"
      title={stats ? `${fmt(stats.today)} visitors today` : undefined}
      aria-live="polite"
    >
      <div className="flex items-center gap-2 text-cream">
        <Eye className="w-5 h-5 text-goldlight" aria-hidden="true" />
        <span className="relative flex h-2 w-2" aria-hidden="true">
          <span className="absolute inline-flex h-full w-full rounded-full bg-green-400 opacity-75 animate-ping" />
          <span className="relative inline-flex h-2 w-2 rounded-full bg-green-400" />
        </span>
        <span className="text-lg font-bold leading-none">{stats ? fmt(stats.live) : '–'}</span>
        <span className="text-xs text-cream/70">on site now</span>
      </div>
      <p className="text-[11px] text-cream/60 mt-1.5">
        {stats ? `${fmt(stats.total)} total visitors` : 'Loading visitors…'}
      </p>
    </div>
  );
}

function AdminLogin() {
  const { login, logout, user } = useAuth();
  const { toast } = useToast();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await login(email, password);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Login failed', 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-cream flex items-center justify-center px-4">
      <Seo title="Admin Login" description="Store administration." path="/admin" />
      <div className="w-full max-w-sm bg-white rounded-[2rem] border border-espresso/5 p-8 shadow-xl shadow-espresso/5">
        <img src="/logo.png" alt="" className="w-12 mx-auto mb-4" />
        <h1 className="font-serif text-2xl font-semibold text-espresso text-center mb-1">Admin Portal</h1>
        <p className="text-xs text-cocoa-light text-center mb-6">Quality Dates and Nuts</p>

        {user && !['admin', 'staff'].includes(user.role || '') ? (
          <div className="text-center space-y-4">
            <ShieldAlert className="w-8 h-8 text-red-500 mx-auto" aria-hidden="true" />
            <p className="text-sm text-cocoa">Signed in as <strong>{user.email}</strong>, which is not an admin account.</p>
            <button onClick={logout} className={btnPrimary}>Sign out and try again</button>
          </div>
        ) : (
          <form onSubmit={submit} className="space-y-3">
            <input required type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Admin email" aria-label="Admin email" className={inputCls} autoComplete="email" />
            <input required type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Password" aria-label="Password" className={inputCls} autoComplete="current-password" />
            <button type="submit" disabled={busy} className={`${btnPrimary} w-full py-3.5`}>
              {busy ? 'Signing in…' : 'Sign in'}
            </button>
          </form>
        )}
        <Link to="/" className="block text-center text-xs text-cocoa-light mt-6 hover:text-espresso">← Back to store</Link>
      </div>
    </div>
  );
}

export default function AdminLayout() {
  const { user, loading, logout } = useAuth();
  // On tablets and phones the sidebar slides in from a menu button
  const [menuOpen, setMenuOpen] = useState(false);
  const { pathname } = useLocation();
  useEffect(() => setMenuOpen(false), [pathname]);

  if (loading) {
    return <div className="min-h-screen bg-cream flex items-center justify-center text-cocoa-light">Loading…</div>;
  }
  if (!user || !['admin', 'staff'].includes(user.role || '')) return <AdminLogin />;
  const visibleNav = nav.filter((item) => user.role === 'admin' || !item.adminOnly);

  return (
    <div className="min-h-screen bg-cream flex">
      <Seo title="Admin Portal" description="Store administration." path="/admin" />

      {/* top bar with menu button — tablets and phones only */}
      <div className="lg:hidden fixed top-0 inset-x-0 z-30 h-14 bg-espresso text-cream flex items-center gap-3 px-4">
        <button onClick={() => setMenuOpen(true)} aria-label="Open admin menu" aria-expanded={menuOpen} className="p-2 -ml-2 rounded-full hover:bg-cream/10">
          <Menu className="w-6 h-6" aria-hidden="true" />
        </button>
        <p className="font-serif font-bold text-sm">Quality D&amp;N <span className="text-[10px] uppercase tracking-widest text-goldlight ml-1">Admin</span></p>
      </div>
      {menuOpen && <div className="lg:hidden fixed inset-0 z-30 bg-espresso/50" onClick={() => setMenuOpen(false)} aria-hidden="true" />}

      {/* sidebar */}
      <aside className={`w-60 flex-shrink-0 bg-espresso text-cream/80 flex flex-col fixed inset-y-0 left-0 z-40 overflow-y-auto transition-transform lg:translate-x-0 ${menuOpen ? 'translate-x-0' : '-translate-x-full'}`}>
        <button onClick={() => setMenuOpen(false)} aria-label="Close admin menu" className="lg:hidden absolute top-4 right-3 p-2 rounded-full hover:bg-cream/10 text-cream">
          <X className="w-5 h-5" aria-hidden="true" />
        </button>
        <div className="p-5 flex items-center gap-3 border-b border-cream/10">
          <img src="/logo.png" alt="" className="w-9" />
          <div>
            <p className="font-serif font-bold text-cream text-sm leading-tight">Quality D&amp;N</p>
            <p className="text-[10px] uppercase tracking-widest text-goldlight">Admin</p>
          </div>
        </div>
        <VisitorCounter />
        <nav className="flex-1 p-3 space-y-1" aria-label="Admin navigation">
          {visibleNav.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              className={({ isActive }) =>
                `flex items-center gap-3 px-4 py-3 rounded-2xl text-sm font-medium transition-colors ${
                  isActive ? 'bg-gold text-espresso' : 'hover:bg-cream/10 text-cream/80'
                }`
              }
            >
              <item.icon className="w-5 h-5" aria-hidden="true" />
              {item.label}
            </NavLink>
          ))}
        </nav>
        <div className="p-3 border-t border-cream/10 space-y-1">
          <Link to="/" className="flex items-center gap-3 px-4 py-3 rounded-2xl text-sm font-medium hover:bg-cream/10">
            <Store className="w-5 h-5" aria-hidden="true" /> View store
          </Link>
          <button onClick={logout} className="w-full flex items-center gap-3 px-4 py-3 rounded-2xl text-sm font-medium hover:bg-cream/10 text-left">
            <LogOut className="w-5 h-5" aria-hidden="true" /> Sign out
          </button>
        </div>
      </aside>

      <main className="flex-1 min-w-0 lg:ml-60 p-4 pt-20 sm:p-6 sm:pt-20 lg:p-8 max-w-[1200px]">
        <Suspense fallback={<p className="text-cocoa-light">Loading…</p>}>
          <Outlet />
        </Suspense>
      </main>
    </div>
  );
}
