import { describe, expect, it } from 'vitest';
import { detectTextLanguage } from '../src/engine/detect';

describe('detectTextLanguage: the language of a staff-written answer', () => {
  it('knows the script languages', () => {
    expect(detectTextLanguage('存款通常在5分钟内到账。如果超过这个时间，请把付款凭证发给我们。')).toBe('zh');
    expect(detectTextLanguage('หากต้องการฝากเงิน ให้ไปที่ Wallet > Deposit แล้วทำตามขั้นตอน')).toBe('th');
    expect(detectTextLanguage('Tiền nạp thường được cộng vào tài khoản trong vòng 5 phút.')).toBe('vi');
  });
  it('tells English, Malay, Filipino and plain Vietnamese apart', () => {
    expect(detectTextLanguage('To deposit, go to Wallet > Deposit, choose a payment method and follow the steps.')).toBe('en');
    expect(detectTextLanguage('Untuk deposit, pergi ke Wallet > Deposit, pilih kaedah pembayaran dan ikut langkah yang diberi.')).toBe('ms');
    expect(detectTextLanguage('Para mag deposit, pumunta sa Wallet > Deposit, piliin ang paraan ng pagbabayad at sundin ang mga hakbang.')).toBe('tl');
    expect(detectTextLanguage('De nap tien, anh chi vao Wallet va chon phuong thuc thanh toan cho tai khoan cua ban.')).toBe('vi');
  });
  it('says null when it cannot tell, so the caller keeps its assumption', () => {
    expect(detectTextLanguage('')).toBeNull(); expect(detectTextLanguage('MYR 500')).toBeNull(); expect(detectTextLanguage('Wallet Deposit')).toBeNull();
  });
});
