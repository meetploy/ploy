/**
 * User type returned from auth operations.
 */
export interface PloyUser {
	id: string;
	email: string;
	emailVerified: boolean;
	createdAt: string;
	metadata: Record<string, unknown> | null;
}

/**
 * Auth response containing user and tokens.
 */
export interface AuthResponse {
	user: PloyUser;
	accessToken: string;
	refreshToken: string;
}

/**
 * Token refresh response.
 */
export interface RefreshResponse {
	accessToken: string;
	refreshToken: string;
}

/**
 * Auth context value.
 */
export interface AuthContextValue {
	user: PloyUser | null;
	isLoading: boolean;
	isAuthenticated: boolean;
	accessToken: string | null;
	signUp: (
		email: string,
		password: string,
		metadata?: Record<string, unknown>,
	) => Promise<AuthResponse>;
	signIn: (email: string, password: string) => Promise<AuthResponse>;
	signOut: () => Promise<void>;
	refreshSession: () => Promise<void>;
}

/**
 * Sign in form props.
 */
export interface SignInFormProps {
	onSuccess?: (user: PloyUser) => void;
	onError?: (error: Error) => void;
	redirectTo?: string;
	className?: string;
}

/**
 * Sign up form props.
 */
export interface SignUpFormProps {
	onSuccess?: (user: PloyUser) => void;
	onError?: (error: Error) => void;
	redirectTo?: string;
	className?: string;
	/** Additional fields to include in the form */
	fields?: string[];
}
