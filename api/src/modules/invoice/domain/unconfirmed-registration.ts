/**
 * The government said this DPS number already became an NFS-e, on a DPS that may have been sent
 * before, and the lookup did not show the note yet. Until it does, the invoice is never rejected,
 * refunded, renumbered or sent again, except by the platform administrator
 * (`CLOSED_WITHOUT_CONFIRMATION`).
 */
export const DPS_REGISTRATION_UNCONFIRMED = 'DPS_REGISTRATION_UNCONFIRMED';

/**
 * Error code of an invoice the platform administrator closed after looking for it on the portal by
 * hand. Nobody proved the note does not exist, so it keeps being looked for after that.
 */
export const CLOSED_WITHOUT_CONFIRMATION = 'CLOSED_WITHOUT_CONFIRMATION';

/** Least time in review, and since the last send, before a person may close the invoice. */
export const CLOSE_WAIT_MS = 24 * 3_600_000;

/** How long the portal is still asked, once a day, about a closed invoice. */
export const CLOSED_LOOKUP_DAYS = 180;

export const closedWithoutConfirmationMessage = (reason: string): string =>
  `Encerrada sem confirmação do portal pelo administrador da plataforma, que conferiu a nota no portal do governo. O crédito voltou e o número não será usado de novo. Motivo: ${reason}`;

export const FOUND_AFTER_CLOSING_MESSAGE =
  'A nota apareceu no portal do governo depois de encerrada sem confirmação e voltou a valer aqui. Se a venda foi emitida de novo, ela tem duas notas: confira e cancele a que sobrar.';
