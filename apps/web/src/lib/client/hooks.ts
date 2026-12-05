'use client';

import { hasStaffPermission, type Permission, type StaffRole } from '@legalos/contracts';
import { useSession } from './session';
import { useApiQuery } from '@/components/ui';

/** Hides controls the API would refuse anyway. The API remains the authority. */
export function useCan() {
  const { profile } = useSession();
  const role = profile?.user.staffRole as StaffRole | undefined;
  return (perm: Permission) => (role ? hasStaffPermission(role, perm) : false);
}

export interface StaffMember {
  id: string;
  email: string;
  full_name: string;
  staff_role: string;
  is_active: boolean;
}

export interface TenantOverview {
  tenant: {
    id: string;
    name: string;
    tenant_type: string;
    jurisdiction: string;
    default_currency: string;
    require_mfa_step_up: boolean;
  };
  enabledModules: string[];
  staffRoster: StaffMember[];
}

export function useTenantOverview() {
  return useApiQuery<TenantOverview>('auth/tenant/overview');
}
