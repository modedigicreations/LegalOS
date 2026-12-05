import { Shell } from '@/components/Shell';

export default function WorkspaceLayout({ children }: { children: React.ReactNode }) {
  return <Shell mode="WORKSPACE">{children}</Shell>;
}
