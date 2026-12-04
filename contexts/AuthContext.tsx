'use client';

import React, { createContext, useContext, useState, useEffect, ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { apiClient, User } from '@/lib/api-client';

interface AuthContextType {
  user: User | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  login: (email: string, password: string) => Promise<{ success: boolean; role?: string; error?: string }>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const router = useRouter();

  useEffect(() => {
    checkAuth();
  }, []);

  const checkAuth = async () => {
    const token = apiClient.getToken();
    if (token) {
      let response = await apiClient.getProfile();

      // A transient failure (offline blip, timeout, or a fetch aborted because the
      // user navigated while it was in flight) is not proof the session is bad.
      // Retry once before drawing any conclusion.
      if (!response.success && !response.authFailed) {
        response = await apiClient.getProfile();
      }

      if (response.success && response.data) {
        setUser(response.data);
      } else if (response.authFailed) {
        // Only a 401 means the token is genuinely invalid — clear it.
        apiClient.logout();
      }
      // Otherwise keep the token: the next page load retries and recovers,
      // instead of silently logging the user out on a dropped request.
    }
    setIsLoading(false);
  };

  const login = async (email: string, password: string) => {
    const response = await apiClient.login(email, password);
    if (response.success && response.data) {
      setUser(response.data.user);
      // The login response has no permission list; load the full profile so
      // per-user grants (menu items, actions) apply without a page refresh.
      void apiClient.getProfile().then((profile) => {
        if (profile.success && profile.data) setUser(profile.data);
      });
      return { success: true, role: response.data.user.role };
    }
    return { success: false, error: response.error || 'Login failed' };
  };

  const logout = () => {
    apiClient.logout();
    setUser(null);
    router.push('/login');
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        isLoading,
        isAuthenticated: !!user,
        login,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
