export { AuthProvider, useAuth } from "./auth-provider.js";
export { SignedIn, SignedOut } from "./control.js";
export { SignInForm } from "./sign-in-form.js";
export { SignUpForm } from "./sign-up-form.js";
export { injectStyles } from "./styles.js";
export { UserButton } from "./user-button.js";
export { UserProfile } from "./user-profile.js";
export { PloyAuthError } from "./types.js";

export type {
	AuthAppearance,
	AuthConfig,
	AuthContextValue,
	AuthProviderId,
	AuthTheme,
	PloyIdentity,
	PloyPasskey,
	PloyUser,
	SignInFormProps,
	SignUpFormProps,
	UserButtonProps,
	UserProfileProps,
} from "./types.js";
