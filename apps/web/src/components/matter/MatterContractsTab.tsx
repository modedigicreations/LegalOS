'use client';

import { useCan } from '@/lib/client/hooks';
import type { ContractsResponse } from '@/lib/client/types';
import { Disclosure, Empty, Loading, Notice, useApiQuery } from '@/components/ui';
import { ContractCard, NewContractForm } from '@/components/contracts';
import type { TabProps } from './common';

export function MatterContractsTab({ matterId, staff }: TabProps) {
  const can = useCan();
  const list = useApiQuery<ContractsResponse>('contracts', { matterId });
  return (
    <>
      {can('matter:update') ? (
        <Disclosure summary="Add a contract">
          <NewContractForm matterId={matterId} staff={staff} onDone={list.reload} />
        </Disclosure>
      ) : null}
      <section className="card">
        <h2>Contracts</h2>
        {list.error ? <Notice tone="error">{list.error}</Notice> : null}
        {list.loading && !list.data ? <Loading /> : null}
        {list.data && list.data.contracts.length === 0 ? <Empty>No contracts on this matter.</Empty> : null}
        <ul className="list">
          {(list.data?.contracts ?? []).map((c) => (
            <ContractCard key={c.id} c={c} onDone={list.reload} />
          ))}
        </ul>
      </section>
    </>
  );
}
