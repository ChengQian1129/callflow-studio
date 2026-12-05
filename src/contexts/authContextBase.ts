import { createContext } from 'react';

export interface User {
  id: number;
  email: string;
  role?: 'user' | 'admin' | string;
  is_verified?: boolean;
  display_name?: string | null;
  locale?: string | null;
  notify_opt_in?: boolean;
  created_at: string;
  last_login_at?: string | null;
}

export interface AuthContextType {
  user: User | null;
  token: string | null;
  login: (token: string, user: User) => void;
  logout: () => void;
  isAuthenticated: boolean;
}

export const AuthContext = createContext<AuthContextType | undefined>(undefined);
