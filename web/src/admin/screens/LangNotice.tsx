import { useNavigate } from 'react-router-dom';
import { usePanel } from '../store';
import { useT } from '../i18n';

/** A reminder at the top of the Knowledge base and the Import page while the merchant's country (and so its languages) was never set. Admins get a button, staff are told to ask an admin. */
export default function LangNotice({ hide, onOpen }: { hide?: boolean; onOpen?: () => void }) {
  const p = usePanel(); const { t } = useT(); const nav = useNavigate();
  if (hide || p.M.country) return null;
  return (
    <div className="note langnotice" role="note">
      <span><b>{t('Set the languages first.')}</b> {p.isAdmin
        ? t('Choose the country and tick the languages in the Languages tab, so the AI knows which languages to translate into.')
        : t('Ask an admin to choose the country and the languages for this merchant (Knowledge base → Languages). Until then the AI does not know which languages to translate into.')}</span>
      {p.isAdmin && <button className="btn sm pri" type="button" onClick={() => (onOpen ? onOpen() : nav('/admin/kb', { state: { tab: 'languages' } }))}>{t('Open Languages')}</button>}
    </div>
  );
}
