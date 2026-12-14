class A {
  void f(String host) throws Exception {
    // ruleid: java-runtime-exec
    Runtime.getRuntime().exec("ping -c 1 " + host);
    // ok: java-runtime-exec
    Runtime.getRuntime().exec("date");
  }
}
