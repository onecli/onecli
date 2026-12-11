const NUMBER = new Intl.NumberFormat("en");

/** A count as the Overview writes it: "1,455". */
export const formatCount = (value: number): string => NUMBER.format(value);
