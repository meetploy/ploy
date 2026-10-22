/**
 * User type returned from auth operations.
 */
export interface PloyUser {
	id: string;
	email: string;
	emailVerified: boolean;
	createdAt: string;
	updatedAt?: string;
	metadata: Record<string, unknown> | null;
}

export type AuthProviderId = "google" | "apple" | "github";

/**
 * Sign-in methods enabled for the project, from `GET /config`.
 */
export interface AuthConfig {
	password: boolean;
	passkey: boolean;
	allowSignups: boolean;
	requireName: boolean;
	providers: { id: AuthProviderId; name: string }[];
}

export interface PloyIdentity {
	id: string;
	provider: AuthProviderId;
	email: string | null;
	createdAt: string;
}

/**
 * Visual customization shared by every Ploy Auth component. Variables map to
 * CSS custom properties (`--ploy-auth-*`) on the component root, so they can
 * also be set from your own stylesheet.
 */
export interface AuthAppearance {
	variables?: {
		colorPrimary?: string;
		colorPrimaryHover?: string;
		colorPrimaryForeground?: string;
		colorBackground?: string;
		colorText?: string;
		colorTextSecondary?: string;
		colorBorder?: string;
		colorInputBackground?: string;
		colorInputBorder?: string;
		colorDanger?: string;
		borderRadius?: string;
		fontFamily?: string;
	};
	/** Hide the "Secured by Ploy Auth" footer. */
	hideBranding?: boolean;
}

export interface PloyPasskey {
	id: string;
	name: string | null;
	deviceType: string | null;
	backedUp: boolean;
	createdAt: string;
	lastUsedAt: string | null;
}

/**
 * Auth context value.
 */
export interface AuthContextValue {
	user: PloyUser | null;
	isLoading: boolean;
	isAuthenticated: boolean;
	/** Enabled sign-in methods, null until loaded. */
	config: AuthConfig | null;
	/**
	 * Error code from a social sign-in redirect (`?ploy_auth_error=`), e.g.
	 * `access_denied`, `account_exists`, `signups_disabled`.
	 */
	redirectError: string | null;
	signUp: (
		email: string,
		password: string,
		metadata?: Record<string, unknown>,
	) => Promise<PloyUser>;
	signIn: (email: string, password: string) => Promise<PloyUser>;
	/** Redirect to Google, Apple or GitHub. Returns to `redirectTo` (default: current page). */
	signInWithProvider: (
		provider: AuthProviderId,
		options?: { redirectTo?: string },
	) => void;
	/** Sign in with a passkey already registered for this site. */
	signInWithPasskey: () => Promise<PloyUser>;
	/** Create a new account secured by a passkey instead of a password. */
	signUpWithPasskey: (
		email: string,
		metadata?: Record<string, unknown>,
	) => Promise<PloyUser>;
	/** Register an additional passkey for the signed-in user. */
	addPasskey: (name?: string) => Promise<void>;
	listPasskeys: () => Promise<PloyPasskey[]>;
	removePasskey: (id: string) => Promise<void>;
	/** Google, Apple and GitHub accounts linked to the signed-in user. */
	listIdentities: () => Promise<PloyIdentity[]>;
	unlinkIdentity: (id: string) => Promise<void>;
	/** Default appearance from `<AuthProvider appearance>`. */
	appearance?: AuthAppearance;
	signOut: () => Promise<void>;
}

/**
 * Theme mode for auth components.
 * - 'auto': Follow system preference / .dark class (default)
 * - 'light': Force light mode
 * - 'dark': Force dark mode
 */
export type AuthTheme = "auto" | "light" | "dark";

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
	/** Theme mode: 'auto' (default), 'light', or 'dark' */
	theme?: AuthTheme;
	/** Colors, radius and font; merged over `<AuthProvider appearance>`. */
	appearance?: AuthAppearance;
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
	/** Theme mode: 'auto' (default), 'light', or 'dark' */
	theme?: AuthTheme;
	/** Colors, radius and font; merged over `<AuthProvider appearance>`. */
	appearance?: AuthAppearance;
}

export interface UserButtonProps {
	/** Link for the "Manage account" menu item, e.g. a page rendering <UserProfile />. */
	userProfileUrl?: string;
	/** Where to go after signing out. Defaults to staying on the page. */
	afterSignOutUrl?: string;
	className?: string;
	theme?: AuthTheme;
	appearance?: AuthAppearance;
}

export interface UserProfileProps {
	/** Where to go after signing out. Defaults to staying on the page. */
	afterSignOutUrl?: string;
	className?: string;
	theme?: AuthTheme;
	appearance?: AuthAppearance;
}
