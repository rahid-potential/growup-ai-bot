/** Demo shop used by `npm run setup` and by the portal's first start. Fictional data only. */
export const DEMO_SHOP_NAME = 'GrowUp Demo Shop';

export const DEMO_PRODUCTS = [
  { sku: 'TSHIRT-BLK-M', name: 'Cotton T-shirt', variant: 'Black / M', price_minor: 65000, stock: 8,
    keywords: ['tshirt', 't-shirt', 'shirt', 'black', 'kalo', 'কালো', 'টি-শার্ট', 'শার্ট'] },
  { sku: 'TSHIRT-BLK-L', name: 'Cotton T-shirt', variant: 'Black / L', price_minor: 65000, stock: 4,
    keywords: ['tshirt', 't-shirt', 'shirt', 'black', 'kalo', 'কালো', 'টি-শার্ট', 'শার্ট'] },
  { sku: 'BAG-BLUE', name: 'Everyday tote bag', variant: 'Blue / One size', price_minor: 45000, stock: 6,
    keywords: ['bag', 'blue', 'nil', 'নীল', 'ব্যাগ', 'tote'] },
];

/** Creates the demo seller and products. Returns { tenant, token }. */
export async function seedDemoShop(store) {
  return store.transaction(async () => {
    const { tenant, token } = await store.createTenant({ name: DEMO_SHOP_NAME, delivery_fee_minor: 6000 });
    for (const product of DEMO_PRODUCTS) await store.upsertProduct(tenant.id, product);
    return { tenant, token };
  });
}
