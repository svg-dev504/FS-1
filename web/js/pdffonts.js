// Is a font a bold one, by its name in the PDF ("ABCDEF+CMBX10",
// "NimbusRomNo9L-Medi": Times's bold is called medium there)?
export const isBoldFont = (name) => /bold|black|heavy|demi|medi(?!um)|^(cm|ec|sf|la|t1)\w{0,4}bx/i.test(String(name || '').replace(/^[A-Z]{6}\+/, ''));
