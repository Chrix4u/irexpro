export function sumDecimalStrings(
  values: Array<string | null | undefined>,
): string | null {
  if (values.length === 0) return "0";
  if (values.some((value) => !value?.trim())) return null;

  const parsed = values.map((value) => {
    const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(value!.trim());
    if (!match) return null;
    return {
      negative: match[1] === "-",
      whole: match[2],
      fraction: match[3] ?? "",
    };
  });
  if (parsed.some((value) => value === null)) return null;

  const decimals = parsed as Array<{
    negative: boolean;
    whole: string;
    fraction: string;
  }>;
  const scale = Math.max(...decimals.map((value) => value.fraction.length), 0);
  const factor = 10n ** BigInt(scale);
  const total = decimals.reduce((acc, value) => {
    const fraction = value.fraction.padEnd(scale, "0") || "0";
    const scaled =
      BigInt(value.whole) * factor + (scale ? BigInt(fraction) : 0n);
    return acc + (value.negative ? -scaled : scaled);
  }, 0n);

  const negative = total < 0n;
  const absolute = negative ? -total : total;
  const whole = absolute / factor;
  const fraction = scale
    ? (absolute % factor).toString().padStart(scale, "0").replace(/0+$/, "")
    : "";
  return `${negative ? "-" : ""}${whole.toString()}${fraction ? `.${fraction}` : ""}`;
}
