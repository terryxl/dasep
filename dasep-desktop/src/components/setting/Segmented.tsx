import { settingsStyles as styles } from "@dasep-ai/component";

/** 分段选择（设置项右值），受控。 */
export default function Segmented({
  options,
  value,
  onChange,
}: {
  options: string[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className={styles.seg}>
      {options.map((opt) => (
        <span
          key={opt}
          className={opt === value ? `${styles.segItem} ${styles.on}` : styles.segItem}
          onClick={() => onChange(opt)}
        >
          {opt}
        </span>
      ))}
    </div>
  );
}
