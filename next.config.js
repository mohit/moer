module.exports = {
  images: {
    // Next 10 has no `images.unoptimized` switch. Any non-default loader makes
    // `/_next/image` answer 404 before it reads or writes `.next/cache/images`,
    // so the server never stores optimized copies. Every <Image> sets
    // `unoptimized`, so this loader is never asked to build a URL.
    loader: 'akamai',
    path: '/',
  },
};
