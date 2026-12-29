#!/bin/sh
set -eu
cd "$(dirname "$0")"/../work/power
export JAVA_HOME="$PWD/jdk/Contents/Home"
mkdir -p classes
"$JAVA_HOME/bin/javac" -source 8 -target 8 -classpath android-36/android.jar -d classes ../../power/E1Display.java
"$JAVA_HOME/bin/java" -cp android-16/lib/d8.jar com.android.tools.r8.D8 --min-api 33 --lib android-36/android.jar --output e1.jar classes/E1Display*.class
