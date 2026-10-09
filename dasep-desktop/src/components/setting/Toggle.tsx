import styles from "../../styles/model-settings.module.scss";

/** 开关（设置项右值），受控。 */
export default function Toggle({
  on,
  onChange,
}: {
  on: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <button
      type="button"
      className={on ? `${styles.sw} ${styles.on}` : styles.sw}
      aria-pressed={on}
      onClick={() => onChange(!on)}
    />
  );
}
