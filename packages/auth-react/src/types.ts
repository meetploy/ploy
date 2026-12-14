/**
 * User type returned from auth operations.
 */
export interface PloyUser {
	id: string;
	email: string;
	emailVerified: boolean;
	/**
	 * Whether the account has a password. Accounts created with a sign-in link,
	 * a passkey or a social provider have none until they set one.
	 */
	hasPassword?: boolean;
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
	/** Password users must verify their email before they can sign in. */
	emailVerificationRequired?: boolean;
	/** Users can reset a forgotten password by email. */
	passwordResetEnabled?: boolean;
	/** Users can sign in with a one-time link sent by email. */
	magicLink?: boolean;
	/** Users can sign in with a 6-digit one-time code sent by email. */
	emailCode?: boolean;
	providers: { id: AuthProviderId; name: string }[];
}

/**
 * Error thrown by auth operations. `code` is the API error code, e.g.
 * `invalid_credentials`, `email_not_verified`, `invalid_token`, `rate_limited`.
 */
export class PloyAuthError extends Error {
	public readonly code: string | null;
	public readonly status: number;

	public constructor(message: string, code: string | null, status: number) {
		super(message);
		this.name = "PloyAuthError";
		this.code = code;
		this.status = status;
	}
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
	/**
	 * Create a password account. When the project requires a verified email,
	 * the verification link returns to `redirectTo` (default: current page).
	 */
	signUp: (
		email: string,
		password: string,
		metadata?: Record<string, unknown>,
		options?: { redirectTo?: string },
	) => Promise<PloyUser>;
	/**
	 * Sign in with email and password. Rejects with a `PloyAuthError` with code
	 * `email_not_verified` while the project requires a verified email.
	 */
	signIn: (email: string, password: string) => Promise<PloyUser>;
	/**
	 * Email a password reset link. Resolves the same whether or not an account
	 * exists. The link opens the hosted reset page and returns to `redirectTo`.
	 */
	requestPasswordReset: (
		email: string,
		options?: { redirectTo?: string },
	) => Promise<void>;
	/** Set a new password with the token from a reset link. Signs out every session. */
	resetPassword: (token: string, password: string) => Promise<void>;
	/**
	 * Email a one-time sign-in link (valid for 15 minutes). Resolves the same
	 * whether or not an account exists; for an unknown address the link creates
	 * the account when sign-ups are allowed, with `metadata` (e.g. `{ name }`).
	 * Rejects with code `name_required` when a new account needs a name.
	 */
	sendMagicLink: (
		email: string,
		options?: { redirectTo?: string; metadata?: Record<string, unknown> },
	) => Promise<void>;
	/**
	 * Email a 6-digit sign-in code (valid for 10 minutes, replaces any earlier
	 * code). Same rules as `sendMagicLink`; when sign-in links are enabled too,
	 * the email also carries a link to `redirectTo`.
	 */
	sendEmailCode: (
		email: string,
		options?: { redirectTo?: string; metadata?: Record<string, unknown> },
	) => Promise<void>;
	/**
	 * Sign in with an emailed code. Rejects with code `invalid_code`, or
	 * `too_many_attempts` after five wrong codes (request a new one).
	 */
	verifyEmailCode: (email: string, code: string) => Promise<PloyUser>;
	/**
	 * Change the signed-in user's password, or set one for an account without a
	 * password. `currentPassword` is required when `user.hasPassword` is true.
	 * Signs out every other session.
	 */
	changePassword: (input: {
		currentPassword?: string;
		newPassword: string;
	}) => Promise<PloyUser>;
	/** Send the verification email again. Resolves the same for unknown accounts. */
	resendVerification: (
		email: string,
		options?: { redirectTo?: string },
	) => Promise<void>;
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
	/** Base URL of the auth routes, e.g. `/_ploy/auth`. */
	apiUrl?: string;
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
	/**
	 * Additional fields to include in the form, saved as user metadata. A
	 * required `name` field is added automatically when the project requires a
	 * name.
	 */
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
