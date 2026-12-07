/* three.js が使えない環境でのスモークテスト用の万能スタブ。描画はしない。
   未知のプロパティ/メソッドは何でも受けて自分自身に近いスタブを返し、数値としては 0 になる。 */
(function () {
  const make = (name) => {
    const fn = function () { return make(name + '()'); };
    return new Proxy(fn, {
      get(t, k) {
        if (k === Symbol.toPrimitive) return () => 0;
        if (k === Symbol.iterator) return function* () {};
        if (k === 'then') return undefined;
        if (k === 'length' || k === 'count') return make(name + '.' + String(k));      // 関数の own 'length'(=0) ではなくスタブを返す(.length() も数値としても使える)
        if (k === 'isMesh' || k === 'isObject3D') return false;
        if (k === 'toString') return () => '[stub ' + name + ']';
        if (k === 'valueOf') return () => 0;
        if (typeof k === 'symbol') return undefined;
        if (!(k in t)) t[k] = make(name + '.' + String(k));
        return t[k];
      },
      set(t, k, v) { t[k] = v; return true; },
      construct() { return make('new ' + name); },
      apply() { return make(name + '()'); }
    });
  };
  const THREE = new Proxy({}, { get(t, k) {
    if (k === 'GLTFLoader') return t.GLTFLoader;
    if (!(k in t)) t[k] = make('THREE.' + String(k));
    return t[k];
  }, set(t, k, v) { t[k] = v; return true; } });
  // GLTFLoader は常に失敗(= 外部GLB無しの経路を通す)
  THREE.GLTFLoader = class { load(url, ok, prog, err) { setTimeout(() => err && err(new Error('stub: no network')), 5); } };
  window.THREE = THREE; window.__THREE_STUB__ = true;
})();
