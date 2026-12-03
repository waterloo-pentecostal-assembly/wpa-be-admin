import React from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import Home from './Home';
import SeriesBuilderPage from './seriesBuilder/SeriesBuilderPage';
import Stats from './Stats';
import Login from './Login';
import NotificationHubPage from './notifications/NotificationHubPage';
import UserManagerPage from './users/UserManagerPage';
import ScriptureProxyPage from './scriptureProxy/ScriptureProxyPage';
import MaintenancePage from './maintenance/MaintenancePage';
import FeaturedContentPage from './featured/FeaturedContentPage';
import BugReportsPage from './bugReports/BugReportsPage';
import FeatureFlagsPage from './featureFlags/FeatureFlagsPage';
import EnvGate from './components/EnvGate';
import ProtectedRoute from './components/ProtectedRoute';
import { AuthProvider } from './contexts/AuthContext';
import { EnvProvider } from './contexts/EnvContext';

function App() {
    return (
        <BrowserRouter>
            <AuthProvider>
                <EnvProvider>
                    <EnvGate>
                        <Routes>
                            <Route path="/login" element={<Login />} />
                            <Route
                                path="/"
                                element={
                                    <ProtectedRoute>
                                        <Home />
                                    </ProtectedRoute>
                                }
                            />
                            <Route
                                path="/bible-series"
                                element={
                                    <ProtectedRoute>
                                        <SeriesBuilderPage />
                                    </ProtectedRoute>
                                }
                            />
                            <Route
                                path="/stats"
                                element={
                                    <ProtectedRoute>
                                        <Stats />
                                    </ProtectedRoute>
                                }
                            />
                            <Route
                                path="/notifications"
                                element={
                                    <ProtectedRoute>
                                        <NotificationHubPage />
                                    </ProtectedRoute>
                                }
                            />
                            <Route
                                path="/users"
                                element={
                                    <ProtectedRoute>
                                        <UserManagerPage />
                                    </ProtectedRoute>
                                }
                            />
                            <Route
                                path="/scripture-proxy"
                                element={
                                    <ProtectedRoute>
                                        <ScriptureProxyPage />
                                    </ProtectedRoute>
                                }
                            />
                            <Route
                                path="/maintenance"
                                element={
                                    <ProtectedRoute>
                                        <MaintenancePage />
                                    </ProtectedRoute>
                                }
                            />
                            <Route
                                path="/featured"
                                element={
                                    <ProtectedRoute>
                                        <FeaturedContentPage />
                                    </ProtectedRoute>
                                }
                            />
                            <Route
                                path="/bug-reports"
                                element={
                                    <ProtectedRoute>
                                        <BugReportsPage />
                                    </ProtectedRoute>
                                }
                            />
                            <Route
                                path="/feature-flags"
                                element={
                                    <ProtectedRoute>
                                        <FeatureFlagsPage />
                                    </ProtectedRoute>
                                }
                            />
                            <Route path="*" element={<Navigate to="/" replace />} />
                        </Routes>
                    </EnvGate>
                </EnvProvider>
            </AuthProvider>
        </BrowserRouter>
    );
}

export default App;
