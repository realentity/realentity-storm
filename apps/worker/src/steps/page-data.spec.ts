import { holdsData, pageDataOf } from "./page-data";

const ld = (value: unknown) => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;

// M78-T1: a page's machine-readable data, any schema.org type, as an expression reads it.
describe("page.data's reading of a page", () => {
  it("gives every JSON-LD node, any type: @type as type, @id as id, enumerations by name, @context left out", () => {
    const html = `<html><head><title>Concert &amp; more</title>${ld({
      "@context": "https://schema.org",
      "@type": "Event",
      "@id": "https://tickets.example/e/1",
      name: "Spring concert",
      eventStatus: "https://schema.org/EventScheduled",
      location: { "@type": "Place", name: "Hall" },
      offers: [{ "@type": "Offer", price: "25.00", priceCurrency: "EUR", availability: "http://schema.org/InStock" }],
    })}</head></html>`;
    expect(pageDataOf(html)).toEqual({
      title: "Concert & more",
      data: [
        {
          type: "Event",
          id: "https://tickets.example/e/1",
          name: "Spring concert",
          eventStatus: "EventScheduled",
          location: { type: "Place", name: "Hall" },
          offers: [{ type: "Offer", price: "25.00", priceCurrency: "EUR", availability: "InStock" }],
        },
      ],
      meta: {},
      itemprops: 0,
    });
  });

  it("flattens @graph and lists a mainEntity on its own too; several types stay a list; broken blocks are skipped", () => {
    const html = [
      ld({
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "WebPage", name: "Page", mainEntity: { "@type": "Recipe", name: "Soup" } },
          { "@type": ["Product", "http://schema.org/IndividualProduct"], name: "Kettle" },
        ],
      }),
      '<script type="application/ld+json">{ not json</script>',
      ld([{ "@type": "Organization", name: "Shop" }, { name: "no type: not a node" }]),
    ].join("");
    const { data } = pageDataOf(html);
    expect(data).toEqual([
      { type: "WebPage", name: "Page", mainEntity: { type: "Recipe", name: "Soup" } },
      { type: "Recipe", name: "Soup" },
      { type: ["Product", "IndividualProduct"], name: "Kettle" },
      { type: "Organization", name: "Shop" },
    ]);
  });

  it("gives meta and itemprop values by name, the first of each, and counts only itemprop as data", () => {
    const html =
      '<meta property="og:title" content="Kettle — Shop"><meta name="viewport" content="width=device-width">' +
      '<meta property="product:price:amount" content="49.99"><meta property="OG:TITLE" content="second">' +
      '<span itemprop="price" content="49.99"></span><link itemprop="availability" href="https://schema.org/InStock">';
    const page = pageDataOf(html);
    expect(page.meta).toEqual({
      "og:title": "Kettle — Shop",
      viewport: "width=device-width",
      "product:price:amount": "49.99",
      price: "49.99",
      availability: "https://schema.org/InStock",
    });
    expect(page.title).toBe("Kettle — Shop");
    expect(page.itemprops).toBe(2);
    expect(holdsData(page)).toBe(true);
    // Meta tags alone (every page has some) aren't data: such a page opens in the browser.
    expect(holdsData(pageDataOf('<meta property="og:title" content="x"><meta property="product:price:amount" content="1">'))).toBe(false);
  });

  it("holds data when it has a node, or one of the types asked for when given", () => {
    const shop = pageDataOf(ld({ "@type": "Organization", name: "Shop" }) + ld({ "@type": ["Product", "Thing"], name: "Kettle" }));
    expect(holdsData(shop)).toBe(true);
    expect(holdsData(shop, ["Product"])).toBe(true);
    expect(holdsData(shop, ["ProductGroup", "Event"])).toBe(false);
    expect(holdsData(pageDataOf("<p>Only text</p>"))).toBe(false);
    expect(holdsData(pageDataOf('<span itemprop="price" content="1">'), ["Product"])).toBe(false);
  });
});
