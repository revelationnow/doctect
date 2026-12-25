import React, { useState } from 'react';
import { createBrowserRouter, RouterProvider, Routes, Route, useLocation, useNavigate } from 'react-router-dom';
import type { Location } from 'react-router-dom';
import { LandingPage } from './pages/LandingPage';
import { EditorPage } from './pages/EditorPage';
import { AnalyticsDashboard } from './pages/AnalyticsDashboard';
import { LoginPage } from './pages/LoginPage';
import { GalleryPage } from './pages/GalleryPage';
import { GalleryDetailPage } from './pages/GalleryDetailPage';
import { GalleryDetailModal } from './components/gallery/GalleryDetailModal';
import { ProfilePage } from './pages/ProfilePage';
import { MergeRequestPage } from './pages/MergeRequestPage';
import { WelcomePage } from './pages/WelcomePage';
import { AccountSettingsPage } from './pages/AccountSettingsPage';
import { MyProjectsPage } from './pages/MyProjectsPage';
import { AdminModerationPage } from './pages/AdminModerationPage';
import { ErrorBoundary } from './components/ErrorBoundary';
import { PageTracker } from './components/PageTracker';
import { useSession } from './lib/auth-client';
import { Navigate } from 'react-router-dom';
import { useCurrentUser } from './hooks/useCurrentUser';
import { WorkspaceBootstrapGate } from './components/workspace/WorkspaceBootstrapGate';
import { localWorkspaceStore } from './services/localWorkspace/index';
import { readGalleryOpenRequest } from './services/galleryOpen';

// Code-split the docs subsystem: its bundled markdown corpus (108 files) and
// pages are large and only ever needed on /docs/*, so lazy-load them into a
// separate chunk rather than paying that download+parse on every other route.
const DocsSection = React.lazy(() =>
  import('./pages/docs/DocsSection').then(m => ({ default: m.DocsSection })));

const RouteFallback = () => (
  <div className="p-10 flex justify-center"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600" /></div>
);

function RoutedApp() {
  return (
    <>
      <PageTracker />
      <AppRoutes />
    </>
  );
}

export const appRouter = createBrowserRouter([
  { path: '*', element: <RoutedApp /> },
]);

function App() {
  return <RouterProvider router={appRouter} />;
}

function AppRoutes() {
  const location = useLocation();
  const backgroundLocation = (location.state as { backgroundLocation?: Location } | null)?.backgroundLocation;

  return (
    <ErrorBoundary>
      <Routes location={backgroundLocation || location}>
        <Route path="/" element={<LandingPage />} />
        <Route path="/app" element={<EditorRoute />} />
        <Route path="/docs/*" element={<React.Suspense fallback={<RouteFallback />}><DocsSection /></React.Suspense>} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/gallery" element={<GalleryPage />} />
        <Route path="/gallery/:id" element={<GalleryDetailPage />} />
        <Route path="/u/:username" element={<ProfilePage />} />
        <Route path="/mr/:id" element={<MergeRequestPage />} />
        <Route
          path="/analytics"
          element={
            <AuthGuard>
              <AnalyticsDashboard />
            </AuthGuard>
          }
        />
        <Route
          path="/welcome"
          element={
            <AuthGuard>
              <WelcomePage />
            </AuthGuard>
          }
        />
        <Route
          path="/account"
          element={
            <AuthGuard>
              <AccountSettingsPage />
            </AuthGuard>
          }
        />
        <Route
          path="/projects"
          element={
            <AuthGuard>
              <MyProjectsPage />
            </AuthGuard>
          }
        />
        <Route
          path="/admin/moderation"
          element={
            <ModeratorGuard />
          }
        />
      </Routes>
      {backgroundLocation && (
        <Routes>
          <Route path="/gallery/:id" element={<GalleryDetailModal />} />
        </Routes>
      )}
    </ErrorBoundary>
  );
}

/** Gallery Direct Open: the request is read once from history state. Settling it replaces the entry so back,
 * forward and reload do not repeat the open, while this route and the gate stay mounted. Back to gallery after a
 * failed open also replaces, so the entry still holding the request is not left behind for browser back to re-run. */
function EditorRoute() {
  const location = useLocation();
  const navigate = useNavigate();
  const [galleryOpen] = useState(() => readGalleryOpenRequest(location.state));
  const [viewFirst] = useState(() => (location.state as { viewFirst?: unknown } | null)?.viewFirst === true);
  return (
    <WorkspaceBootstrapGate
      store={localWorkspaceStore}
      galleryOpen={galleryOpen}
      viewFirst={viewFirst}
      onGalleryOpenSettled={() => navigate('/app', { replace: true, state: null })}
      onBackToGallery={id => navigate(`/gallery/${id}`, { replace: true })}
      renderEditor={({ store, initialWorkspace, initialWarnings, onWorkspaceChange, onReady, openAt, startInViewer }) => (
        <EditorPage
          store={store}
          initialWorkspace={initialWorkspace}
          initialWarnings={initialWarnings}
          onWorkspaceChange={onWorkspaceChange}
          onReady={onReady}
          openAt={openAt}
          startInViewer={startInViewer}
        />
      )}
    />
  );
}

function AuthGuard({ children }: { children: React.ReactNode }) {
  const { data: session, isPending, error } = useSession();
  const location = useLocation();

  if (isPending) return <div className="p-10 flex justify-center"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div></div>;

  if (!session) {
    return <Navigate to="/login" state={{ from: location.pathname }} />;
  }

  // Optional: Check strictly for admin role if the backend enforces it, 
  // but the backend will return 403 if not admin, so the dashboard will likely show an error.
  // For better UX, we can check here too.
  /*
  if (session.user.role !== 'admin') {
      return <div className="p-8 text-center text-red-600">Access Denied. Admins only.</div>;
  }
  */

  return <>{children}</>;
}

export function ModeratorGuard() {
  const { user, loading, error } = useCurrentUser();
  const location = useLocation();

  if (loading) return <div aria-label="Loading account authority" className="p-10 flex justify-center"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600" /></div>;
  if (error) return <div role="alert" className="p-8 text-center text-red-700">Unable to verify account authority. Try again.</div>;
  if (!user) return <Navigate to="/login" state={{ from: location.pathname }} />;
  if (user.role !== 'admin' && user.role !== 'owner') return <div className="p-8 text-center text-red-700">Access denied. Moderators only.</div>;

  return <AdminModerationPage actorRole={user.role} />;
}

export default App;
