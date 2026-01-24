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
 * Auth context value.
 */
export interface AuthContextValue {
	user: PloyUser | null;
	isLoading: boolean;
	isAuthenticated: boolean;
	signUp: (
		email: string,
		password: string,
		metadata?: Record<string, unknown>,
	) => Promise<PloyUser>;
	signIn: (email: string, password: string) => Promise<PloyUser>;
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
	/** Callback when user clicks "Sign up" link */
	onSignUpClick?: () => void;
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
	/** Callback when user clicks "Sign in" link */
	onSignInClick?: () => void;
}
