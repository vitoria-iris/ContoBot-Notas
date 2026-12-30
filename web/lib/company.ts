/**
 * The company responsible for ContoBot. The only place its name and CNPJ are written: the Terms, the Privacy
 * Notice and the Addendum (`{company}` and `{companyTaxId}` in the messages), the FAQ, /about and llms.txt read it.
 */
export const COMPANY_NAME = "VIMM Tecnologia Ltda";
export const COMPANY_TAX_ID = "70.928.467/0001-81";

/** Puts the company in a legal text. */
export const withCompany = (text: string): string =>
  text.replaceAll("{company}", COMPANY_NAME).replaceAll("{companyTaxId}", COMPANY_TAX_ID);
