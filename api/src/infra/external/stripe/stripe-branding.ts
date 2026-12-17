import type Stripe from 'stripe';

export function checkoutBranding(
  success: URL,
): Stripe.Checkout.SessionCreateParams.BrandingSettings {
  const url = new URL('/icon-512.png', success).href;
  return {
    display_name: 'ContoBot',
    background_color: '#ffffff',
    button_color: '#0e7c7b',
    border_style: 'rounded',
    font_family: 'inter',
    ...(success.protocol === 'https:' && {
      logo: { type: 'url' as const, url },
      icon: { type: 'url' as const, url },
    }),
  };
}
