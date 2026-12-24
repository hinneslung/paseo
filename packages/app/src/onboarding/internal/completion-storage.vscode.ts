import type { OnboardingCompletionStorage } from "./model";

// VS Code opens the current folder on first use. Keep setup available in
// Settings without presenting a desktop pairing wizard over the composer.
export const asyncStorageOnboardingCompletion: OnboardingCompletionStorage = {
  isCompleted: async () => true,
  markCompleted: async () => undefined,
};
