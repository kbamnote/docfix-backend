/** Server-side permission matrix. The admin UI may hide buttons, but this is what actually decides. */
export type Role = 'super_admin' | 'finance_manager' | 'marketing_manager' | 'content_creator' | 'support_executive' | 'partner' | 'affiliate' | 'customer';

export type Permission =
  | 'users.read' | 'users.manage'
  | 'subscriptions.read' | 'plans.manage'
  | 'revenue.read' | 'growth.read' | 'reports.read' | 'budget.read' | 'expenses.manage'
  | 'commissions.read' | 'commissions.manage' | 'commission_programs.approve'
  | 'payouts.create' | 'payouts.approve' | 'payouts.mark_paid'
  | 'promoters.read' | 'promoters.approve'
  | 'campaigns.read' | 'campaigns.manage' | 'campaigns.assign' | 'promoter_scripts.manage' | 'budget.manage'
  | 'notifications.manage' | 'exams.manage' | 'exams.verify'
  | 'content.manage' | 'content.calendar' | 'content.publish' | 'content.telegram' | 'content.meta' | 'content.youtube'
  | 'seo.read' | 'seo.manage'
  | 'support.read' | 'support.manage'
  | 'fraud.review' | 'settings.manage' | 'audit.read'
  | 'content.approve' | 'ai.manage' | 'ai.use'
  | 'self.promoter' | 'self.account';

const MATRIX: Record<Role, Permission[]> = {
  super_admin: [
    'users.read', 'users.manage', 'subscriptions.read', 'plans.manage', 'revenue.read', 'growth.read', 'reports.read', 'budget.read', 'expenses.manage', 'commissions.read',
    'commissions.manage', 'commission_programs.approve', 'payouts.create', 'payouts.approve', 'payouts.mark_paid', 'promoters.read',
    'promoters.approve', 'campaigns.read', 'campaigns.manage', 'campaigns.assign', 'promoter_scripts.manage', 'budget.manage', 'content.manage', 'exams.manage', 'exams.verify', 'content.calendar', 'content.publish', 'content.telegram', 'content.meta', 'content.youtube', 'seo.read', 'seo.manage', 'notifications.manage', 'support.read', 'support.manage',
    'fraud.review', 'settings.manage', 'audit.read', 'content.approve', 'ai.manage', 'ai.use', 'self.account',
  ],
  finance_manager: ['revenue.read', 'growth.read', 'reports.read', 'budget.read', 'expenses.manage', 'commissions.read', 'commissions.manage', 'payouts.create', 'payouts.approve', 'payouts.mark_paid', 'promoters.read', 'subscriptions.read', 'self.account'],
  marketing_manager: ['campaigns.read', 'growth.read', 'reports.read', 'budget.read', 'campaigns.manage', 'campaigns.assign', 'promoter_scripts.manage', 'budget.manage', 'promoters.read', 'promoters.approve', 'content.manage', 'exams.manage', 'exams.verify', 'content.calendar', 'content.publish', 'content.telegram', 'content.meta', 'content.youtube', 'seo.read', 'seo.manage', 'content.approve', 'ai.use', 'commissions.read', 'self.account'],
  content_creator: ['content.manage', 'exams.manage', 'content.calendar', 'ai.use', 'campaigns.read', 'self.account'],
  support_executive: ['support.read', 'support.manage', 'subscriptions.read', 'self.account'],
  partner: ['self.promoter', 'self.account'],
  affiliate: ['self.promoter', 'self.account'],
  customer: ['self.account'],
};

export function can(roles: Role[], perm: Permission): boolean {
  return roles.some((r) => MATRIX[r]?.includes(perm));
}

export const ALL_ROLES = Object.keys(MATRIX) as Role[];
