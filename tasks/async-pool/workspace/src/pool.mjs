export async function mapLimit(items, limit, fn) {
  const queue = [...items].map((item, index) => ({ item, index }));
  const results = [];
  const worker = async () => {
    while (queue.length > 0) {
      const { item, index } = queue.shift();
      results[index] = await fn(item, index);
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  return results;
}
