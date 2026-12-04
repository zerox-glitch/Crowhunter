import { useEffect } from "react";
import { GameCanvas } from "../components/GameCanvas";
import { useRealtime } from "../lib/useRealtime";

export function Overlay() {
  const { state, gameEvent, send } = useRealtime("overlay");
  const transparent = state?.settings.transparentBackground ?? false;

  useEffect(() => {
    document.body.classList.toggle("transparent-overlay", transparent);
    document.documentElement.classList.toggle("transparent-overlay", transparent);
    return () => {
      document.body.classList.remove("transparent-overlay");
      document.documentElement.classList.remove("transparent-overlay");
    };
  }, [transparent]);

  if (!state) {
    return <div className="overlay-loading">CROW HUNTER</div>;
  }

  return (
    <main className={`overlay-root ${transparent ? "transparent" : ""}`}>
      <GameCanvas
        settings={state.settings}
        stats={state.stats}
        connection={state.connection}
        gameEvent={gameEvent}
        send={send}
        variant="overlay"
      />
    </main>
  );
}
