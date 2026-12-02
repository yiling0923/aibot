/**
 * The language of a TEXT someone typed in the panel (an answer, a few lines), from its script and its common little words.
 * It is for staff-written answers; customer messages use Engine.detectLang. Returns null when it cannot tell, so the caller keeps the language it already assumes.
 */
import type { Lang } from './types';

const words = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').match(/[a-z]+/g) ?? [];
const set = (s: string) => new Set(s.split(/\s+/));
const EN = set('the to and is are of for in on it you your we our with this that be can will not or if at from by as an have has please when what how do does if any more please then your they');
const MS = set('dan yang untuk di ke dari anda kami akan boleh dengan ini itu pada atau tidak jika sila telah adalah dalam oleh juga saya kita ada tersebut sebelum selepas masa pilih pergi kaedah pembayaran jumlah maksimum minimum akaun bank kata laluan');
const TL = set('ang ng sa mga at ay na para kung ito iyon po mo ko ka namin natin ninyo kayo nila hindi may mayroon lang naman din rin pa pag kapag upang maaari paki ilagay piliin pumunta');
const VI_PLAIN = set('va cua la cho nhu cac mot nhung duoc khong co den tu trong voi anh chi vui long tai khoan tien nap rut can vao ban neu thi se sau truoc khi tren duoi');

export function detectTextLanguage(text: string): Lang | null {
  const t = text.normalize('NFC');
  const cjk = (t.match(/[一-鿿]/g) ?? []).length, thai = (t.match(/[฀-๿]/g) ?? []).length, letters = (t.match(/\p{L}/gu) ?? []).length || 1;
  if (cjk / letters > 0.3) return 'zh';
  if (thai / letters > 0.3) return 'th';
  const vi = (t.match(/[ăâđêôơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỷỹỵ]/gi) ?? []).length;
  if (vi >= 2) return 'vi';
  const w = words(t); if (w.length < 2) return null;
  const n = (s: Set<string>) => w.filter((x) => s.has(x)).length;
  const score: [Lang, number][] = [['en', n(EN)], ['ms', n(MS)], ['tl', n(TL)], ['vi', n(VI_PLAIN)]];
  score.sort((a, b) => b[1] - a[1]);
  const [best, second] = score;
  if (best[1] === 0 || best[1] === second[1]) return null;                       // nothing recognised, or a tie
  return best[0];
}
