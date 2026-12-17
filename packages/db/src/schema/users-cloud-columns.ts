/**
 * The open-source edition's users table has no invite columns (open-source
 * implementation of the seam `users-cloud-columns.ts`, #898)
 */
export function usersCloudColumns(_usersId: unknown) {
  return {};
}
