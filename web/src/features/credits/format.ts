/** Credits to at most two decimals, grouped the Indian way. */
export const formatCredits = (n: number) => new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 }).format(n);
