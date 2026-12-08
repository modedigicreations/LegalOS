'use client';

import { useState } from 'react';
import { SIGNATURE_EXCLUSIONS_NOTE } from '@legalos/contracts';
import { ActionStatus, Check, Disclosure, Field, saveBase64File, useAction } from '@/components/ui';
import { SignaturePad } from './SignaturePad';
import type { SignatureRequestView, SignedFile } from './types';

/**
 * Review, then sign or decline. Signing needs the signer to have opened the
 * document first; the fingerprint they opened is sent back, so a different
 * document is never signed by mistake.
 */
export function SignForm({
  request,
  consentText,
  staff,
  defaultName,
  loadDocument,
  onSign,
  onDecline,
}: {
  request: SignatureRequestView;
  consentText: string;
  staff: boolean;
  defaultName: string;
  loadDocument: () => Promise<SignedFile>;
  onSign: (body: Record<string, unknown>) => Promise<string>;
  onDecline: (reason: string) => Promise<string>;
}) {
  const [opened, setOpened] = useState<string | null>(null);
  const [name, setName] = useState(defaultName);
  const [png, setPng] = useState<string | null>(null);
  const [agree, setAgree] = useState(false);
  const [code, setCode] = useState('');
  const [reason, setReason] = useState('');
  const view = useAction();
  const sign = useAction({ persist: true });
  const decline = useAction({ persist: true });

  return (
    <div className="sign-box" data-testid="sign-form">
      <p className="hint">{SIGNATURE_EXCLUSIONS_NOTE}</p>
      <ol className="sign-steps">
        <li>
          <strong>Read the document.</strong>{' '}
          <button
            type="button"
            className="btn btn-secondary btn-small"
            disabled={view.busy}
            onClick={() =>
              void view.run(async () => {
                const f = await loadDocument();
                saveBase64File(f.fileName, f.mimeType, f.contentBase64);
                setOpened(f.sha256);
              })
            }
          >
            Download the PDF
          </button>
          <ActionStatus error={view.error} message={null} />
          <span className="meta mono" style={{ display: 'block' }}>
            Fingerprint {request.sourceSha256}
          </span>
          {opened && opened !== request.sourceSha256 ? (
            <span className="badge badge-danger">The file you downloaded does not match. Do not sign; contact the firm.</span>
          ) : null}
        </li>
        <li>
          <strong>Sign.</strong>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void sign.run(async () => {
                if (!opened) throw new Error('Download and read the document before signing.');
                if (!agree) throw new Error('Tick the box to agree to sign electronically.');
                return onSign({
                  typedName: name,
                  consent: true,
                  documentSha256: opened,
                  signaturePng: png ?? undefined,
                  totpCode: staff ? code : undefined,
                });
              });
            }}
          >
            <ActionStatus error={sign.error} message={sign.message} />
            <Field label="Your full name" hint="Typed exactly as you sign">
              <input required minLength={2} maxLength={120} autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            <SignaturePad onChange={setPng} />
            <Check label={consentText} checked={agree} onChange={setAgree} />
            {staff ? (
              <Field label="Authenticator code">
                <input
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="\d{6}"
                  maxLength={6}
                  required
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                />
              </Field>
            ) : null}
            <button className="btn" disabled={sign.busy || !opened}>
              Sign
            </button>
          </form>
        </li>
      </ol>
      <Disclosure summary="Decline to sign">
        <Field label="Why are you declining?">
          <input maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
        <ActionStatus error={decline.error} message={decline.message} />
        <button
          type="button"
          className="btn btn-secondary btn-small"
          disabled={decline.busy || reason.trim().length < 3}
          onClick={() => void decline.run(() => onDecline(reason))}
        >
          Decline
        </button>
      </Disclosure>
    </div>
  );
}

export function SignerList({ request }: { request: SignatureRequestView }) {
  return (
    <ol className="signer-list">
      {request.signers.map((s) => (
        <li key={s.id}>
          <span>
            {s.name} <span className="meta">({s.kind === 'STAFF' ? 'firm' : 'client'})</span>
          </span>{' '}
          {s.status === 'SIGNED' ? (
            <span className="badge badge-ok">Signed</span>
          ) : s.status === 'DECLINED' ? (
            <span className="badge badge-danger">Declined</span>
          ) : (
            <span className="badge badge-warn">Waiting</span>
          )}
        </li>
      ))}
    </ol>
  );
}
